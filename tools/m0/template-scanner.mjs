const MULTI_PUNCTS = [
  '>>>=', '===', '!==', '**=', '&&=', '||=', '??=', '>>>', '<<=', '>>=',
  '...', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '**', '<<', '>>',
];

const OPEN_BRACKETS = new Set(['(', '[', '{']);
const CLOSE_BRACKETS = new Set([')', ']', '}']);
const KEYWORDS_ALLOW_REGEX = new Set([
  'return', 'typeof', 'case', 'void', 'delete', 'in', 'of', 'instanceof', 'new',
  'yield', 'await', 'else', 'do', 'throw',
]);
const NON_ENDING_KEYWORDS = new Set([
  'return', 'typeof', 'void', 'delete', 'in', 'of', 'instanceof', 'new', 'yield',
  'await', 'case', 'throw', 'const', 'let', 'var', 'else', 'do',
]);
const CONTINUATION_VALUES = new Set([
  '.', '?.', '(', '[', '+', '-', '*', '/', '%', '==', '===', '!=', '!==', '<', '>',
  '<=', '>=', '&&', '||', '??', '?', ':', '=', '...', 'instanceof', 'in', ',',
]);
const CHAIN_BREAKERS = new Set([
  ';', ',', '=', '+=', '-=', '*=', '/=', '?', ':', '=>', '&&', '||', '??',
  'return', 'const', 'let', 'var', 'if', 'while',
]);
const RIGHT_CHAIN_BREAKERS = new Set([
  ';', ',', '=', '+=', '-=', '*=', '/=', '?', ':', '=>', '&&', '||', '??',
  'const', 'let', 'var', 'if',
]);
const JS_KEYWORDS_NON_VAR = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'typeof', 'new',
  'delete', 'void', 'instanceof', 'in', 'of', 'true', 'false', 'null', 'this',
  'super', 'class', 'extends', 'import', 'export', 'default', 'yield', 'await',
  'async', 'case', 'throw', 'else', 'do', 'try', 'finally',
]);

const HTML_OPEN_TAG_RE = /<([a-zA-Z][a-zA-Z0-9:-]*)(?:\s[^<>]*)?\/?>/g;
const KNOWN_HTML_TAGS = new Set([
  'a', 'abbr', 'address', 'area', 'article', 'aside', 'audio', 'b', 'base', 'bdi', 'bdo', 'blockquote',
  'body', 'br', 'button', 'canvas', 'caption', 'cite', 'code', 'col', 'colgroup', 'data', 'datalist',
  'dd', 'del', 'details', 'dfn', 'dialog', 'div', 'dl', 'dt', 'em', 'embed', 'fieldset', 'figcaption',
  'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'html', 'i',
  'iframe', 'img', 'input', 'ins', 'kbd', 'label', 'legend', 'li', 'link', 'main', 'map', 'mark', 'menu',
  'meta', 'meter', 'nav', 'noscript', 'object', 'ol', 'optgroup', 'option', 'output', 'p', 'param',
  'picture', 'pre', 'progress', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'script', 'search', 'section',
  'select', 'slot', 'small', 'source', 'span', 'strong', 'style', 'sub', 'summary', 'sup', 'table',
  'tbody', 'td', 'template', 'textarea', 'tfoot', 'th', 'thead', 'time', 'title', 'tr', 'track', 'u',
  'ul', 'var', 'video', 'wbr',
  'svg', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'g', 'text', 'tspan',
  'defs', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'pattern', 'use', 'symbol',
  'foreignobject', 'filter', 'fegaussianblur', 'marker', 'desc',
]);
const IDENT_START_RE = /[A-Za-z_$]/;
const IDENT_PART_RE = /[A-Za-z0-9_$]/;
const PLACEHOLDER_TEMPLATE = '__M0_EXPR_';

export function placeholderFor(index) {
  return `${PLACEHOLDER_TEMPLATE}${index}__`;
}

export function placeholderIndices(text) {
  const out = [];
  const re = /__M0_EXPR_(\d+)__/g;
  let m;
  while ((m = re.exec(text)) !== null) out.push(Number(m[1]));
  return out;
}

export function containsHtmlTag(text) {
  HTML_OPEN_TAG_RE.lastIndex = 0;
  let m;
  while ((m = HTML_OPEN_TAG_RE.exec(text)) !== null) {
    const tag = m[1];
    if (tag.includes('-') || KNOWN_HTML_TAGS.has(tag.toLowerCase())) {
      HTML_OPEN_TAG_RE.lastIndex = 0;
      return true;
    }
  }
  HTML_OPEN_TAG_RE.lastIndex = 0;
  return false;
}

function buildLineStarts(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function lineColAt(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const lineIdx = Math.max(0, hi);
  return { line: lineIdx + 1, column: offset - lineStarts[lineIdx] + 1 };
}

function isWhitespaceCode(code) {
  return code <= 32 || code === 0xfeff || code === 0x2028 || code === 0x2029;
}

function isIdentStartChar(ch) {
  return IDENT_START_RE.test(ch) || ch.charCodeAt(0) > 127;
}

function isIdentPartChar(ch) {
  return IDENT_PART_RE.test(ch) || ch.charCodeAt(0) > 127;
}

function decodeEscapeAt(src, backslashIdx, end) {
  const e = src[backslashIdx + 1];
  if (e === undefined || backslashIdx + 1 >= end) return { text: '\\', next: backslashIdx + 1 };
  switch (e) {
    case 'n': return { text: '\n', next: backslashIdx + 2 };
    case 'r': return { text: '\r', next: backslashIdx + 2 };
    case 't': return { text: '\t', next: backslashIdx + 2 };
    case 'b': return { text: '\b', next: backslashIdx + 2 };
    case 'f': return { text: '\f', next: backslashIdx + 2 };
    case 'v': return { text: '\v', next: backslashIdx + 2 };
    case '0': return { text: '\0', next: backslashIdx + 2 };
    case '\n': return { text: '', next: backslashIdx + 2 };
    case '\r': return { text: '', next: src[backslashIdx + 2] === '\n' ? backslashIdx + 3 : backslashIdx + 2 };
    case 'x': {
      const hex = src.slice(backslashIdx + 2, backslashIdx + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        return { text: String.fromCharCode(parseInt(hex, 16)), next: backslashIdx + 4 };
      }
      return { text: 'x', next: backslashIdx + 2 };
    }
    case 'u': {
      if (src[backslashIdx + 2] === '{') {
        const closeBrace = src.indexOf('}', backslashIdx + 3);
        if (closeBrace !== -1 && closeBrace < end) {
          const hex = src.slice(backslashIdx + 3, closeBrace);
          if (/^[0-9a-fA-F]+$/.test(hex)) {
            try {
              return { text: String.fromCodePoint(parseInt(hex, 16)), next: closeBrace + 1 };
            } catch {
              return { text: '', next: closeBrace + 1 };
            }
          }
        }
      }
      const hex = src.slice(backslashIdx + 2, backslashIdx + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        return { text: String.fromCharCode(parseInt(hex, 16)), next: backslashIdx + 6 };
      }
      return { text: 'u', next: backslashIdx + 2 };
    }
    default:
      return { text: e, next: backslashIdx + 2 };
  }
}

function scanStringToken(src, start, end) {
  const quote = src[start];
  let i = start + 1;
  let cooked = '';
  while (i < end) {
    const ch = src[i];
    if (ch === quote) {
      return { token: { type: 'string', value: src.slice(start, i + 1), cooked, start, end: i + 1 }, next: i + 1 };
    }
    if (ch === '\n' || ch === '\r') {
      return { token: { type: 'string', value: src.slice(start, i), cooked, start, end: i, unterminated: true }, next: i };
    }
    if (ch === '\\') {
      const esc = decodeEscapeAt(src, i, end);
      cooked += esc.text;
      i = esc.next;
      continue;
    }
    cooked += ch;
    i += 1;
  }
  return { token: { type: 'string', value: src.slice(start, end), cooked, start, end, unterminated: true }, next: end };
}

function regexAllowedAfter(prevKind, prevVal) {
  if (!prevKind) return true;
  if (prevKind === 'num' || prevKind === 'string' || prevKind === 'template' || prevKind === 'regex') return false;
  if (prevKind === 'ident') return KEYWORDS_ALLOW_REGEX.has(prevVal);
  if (prevKind === 'punct') {
    if (prevVal === ')' || prevVal === ']' || prevVal === '++' || prevVal === '--') return false;
    return true;
  }
  return true;
}

function scanRegexEnd(src, start, end) {
  let j = start + 1;
  let inClass = false;
  while (j < end) {
    const c = src[j];
    if (c === '\n' || c === '\r') return null;
    if (c === '\\') {
      j += 2;
      continue;
    }
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      j += 1;
      while (j < end && /[a-zA-Z]/.test(src[j])) j += 1;
      return j;
    }
    j += 1;
  }
  return null;
}

function findTemplateExprEnd(src, from, end) {
  let depth = 0;
  let i = from;
  let prevKind = null;
  let prevVal = null;
  while (i < end) {
    const ch = src[i];
    const code = ch.charCodeAt(0);
    if (isWhitespaceCode(code)) {
      i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < end && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      i = close === -1 || close + 2 > end ? end : close + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const r = scanStringToken(src, i, end);
      i = r.next;
      prevKind = 'string';
      prevVal = null;
      continue;
    }
    if (ch === '`') {
      const r = scanTemplateToken(src, i, end);
      i = r.next;
      prevKind = 'template';
      prevVal = null;
      continue;
    }
    if (ch === '/' && regexAllowedAfter(prevKind, prevVal)) {
      const regexNext = scanRegexEnd(src, i, end);
      if (regexNext !== null) {
        i = regexNext;
        prevKind = 'regex';
        prevVal = null;
        continue;
      }
    }
    if (ch === '{') {
      depth += 1;
      i += 1;
      prevKind = 'punct';
      prevVal = '{';
      continue;
    }
    if (ch === '}') {
      if (depth === 0) return i;
      depth -= 1;
      i += 1;
      prevKind = 'punct';
      prevVal = '}';
      continue;
    }
    if (isIdentStartChar(ch)) {
      const s = i;
      i += 1;
      while (i < end && isIdentPartChar(src[i])) i += 1;
      prevKind = 'ident';
      prevVal = src.slice(s, i);
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      i += 1;
      while (i < end && /[0-9a-zA-Z_.]/.test(src[i])) i += 1;
      prevKind = 'num';
      prevVal = null;
      continue;
    }
    let matched = null;
    for (const p of MULTI_PUNCTS) {
      if (src.startsWith(p, i) && i + p.length <= end) {
        matched = p;
        break;
      }
    }
    if (matched) {
      i += matched.length;
      prevKind = 'punct';
      prevVal = matched;
    } else {
      i += 1;
      prevKind = 'punct';
      prevVal = ch;
    }
  }
  return end;
}

function scanTemplateToken(src, start, end) {
  let i = start + 1;
  let quasiStart = i;
  let cooked = '';
  const quasis = [];
  const exprSpans = [];
  while (i < end) {
    const ch = src[i];
    if (ch === '\\') {
      const esc = decodeEscapeAt(src, i, end);
      cooked += esc.text;
      i = esc.next;
      continue;
    }
    if (ch === '`') {
      quasis.push({ text: cooked, raw: src.slice(quasiStart, i), start: quasiStart, end: i });
      return {
        token: {
          type: 'template',
          value: src.slice(start, i + 1),
          start,
          end: i + 1,
          quasis,
          exprSpans,
        },
        next: i + 1,
      };
    }
    if (ch === '$' && src[i + 1] === '{') {
      quasis.push({ text: cooked, raw: src.slice(quasiStart, i), start: quasiStart, end: i });
      const exprStart = i + 2;
      const exprEnd = findTemplateExprEnd(src, exprStart, end);
      exprSpans.push({
        start: exprStart,
        end: exprEnd,
        text: src.slice(exprStart, exprEnd).trim(),
      });
      i = exprEnd < end && src[exprEnd] === '}' ? exprEnd + 1 : end;
      quasiStart = i;
      cooked = '';
      continue;
    }
    if (ch === '\r' && src[i + 1] === '\n') {
      cooked += '\n';
      i += 2;
      continue;
    }
    cooked += ch;
    i += 1;
  }
  quasis.push({ text: cooked, raw: src.slice(quasiStart, end), start: quasiStart, end });
  return {
    token: { type: 'template', value: src.slice(start, end), start, end, quasis, exprSpans, unterminated: true },
    next: end,
  };
}

function skipSpaceAndComments(src, i, end) {
  while (i < end) {
    const ch = src[i];
    if (isWhitespaceCode(ch.charCodeAt(0))) {
      i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < end && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      i = close === -1 || close + 2 > end ? end : close + 2;
      continue;
    }
    break;
  }
  return i;
}

export function tokenize(source, options = {}) {
  return makeStream(source, 0, source.length, options.lineOffset || 0, options.firstLineColumnOffset || 0).tokens;
}

function makeStream(src, start, end, lineOffset = 0, firstLineColumnOffset = 0, lineStarts = null) {
  const ls = lineStarts || buildLineStarts(src);
  const tokens = [];
  let i = start;
  let prevKind = null;
  let prevVal = null;

  while (i < end) {
    const ch = src[i];
    const code = ch.charCodeAt(0);
    if (isWhitespaceCode(code)) {
      i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < end && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      i = close === -1 || close + 2 > end ? end : close + 2;
      continue;
    }
    let tok = null;
    if (ch === "'" || ch === '"') {
      const r = scanStringToken(src, i, end);
      tok = r.token;
      i = r.next;
      prevKind = 'string';
      prevVal = null;
    } else if (ch === '`') {
      const r = scanTemplateToken(src, i, end);
      tok = r.token;
      i = r.next;
      prevKind = 'template';
      prevVal = null;
    } else if (ch === '/' && regexAllowedAfter(prevKind, prevVal)) {
      const regexNext = scanRegexEnd(src, i, end);
      if (regexNext !== null) {
        tok = { type: 'regex', value: src.slice(i, regexNext), start: i, end: regexNext };
        i = regexNext;
        prevKind = 'regex';
        prevVal = null;
      } else {
        tok = { type: 'punct', value: '/', start: i, end: i + 1 };
        i += 1;
        prevKind = 'punct';
        prevVal = '/';
      }
    } else if (isIdentStartChar(ch)) {
      const s = i;
      i += 1;
      while (i < end && isIdentPartChar(src[i])) i += 1;
      const word = src.slice(s, i);
      tok = { type: 'ident', value: word, start: s, end: i };
      prevKind = 'ident';
      prevVal = word;
    } else if ((ch >= '0' && ch <= '9') || (ch === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      const s = i;
      i += 1;
      while (i < end && /[0-9a-zA-Z_.]/.test(src[i])) i += 1;
      tok = { type: 'num', value: src.slice(s, i), start: s, end: i };
      prevKind = 'num';
      prevVal = null;
    } else {
      let matched = null;
      for (const p of MULTI_PUNCTS) {
        if (src.startsWith(p, i) && i + p.length <= end) {
          matched = p;
          break;
        }
      }
      const val = matched || ch;
      tok = { type: 'punct', value: val, start: i, end: i + val.length };
      i += val.length;
      prevKind = 'punct';
      prevVal = val;
    }

    const pos = lineColAt(ls, tok.start);
    const endPos = lineColAt(ls, Math.max(tok.start, tok.end - 1));
    tok.line = pos.line + lineOffset;
    tok.endLine = endPos.line + lineOffset;
    tok.column = pos.column + (pos.line === 1 ? firstLineColumnOffset : 0);
    tokens.push(tok);
  }

  const depths = new Array(tokens.length);
  const bracketMap = new Map();
  const stack = [];
  for (let k = 0; k < tokens.length; k++) {
    const v = tokens[k].type === 'punct' ? tokens[k].value : '';
    if (CLOSE_BRACKETS.has(v)) {
      const want = v === ')' ? '(' : v === ']' ? '[' : '{';
      let found = -1;
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].v === want) {
          found = s;
          break;
        }
      }
      if (found !== -1) {
        const openK = stack[found].k;
        stack.length = found;
        bracketMap.set(openK, k);
        bracketMap.set(k, openK);
      }
      depths[k] = stack.length;
    } else if (OPEN_BRACKETS.has(v)) {
      depths[k] = stack.length;
      stack.push({ v, k });
    } else {
      depths[k] = stack.length;
    }
  }

  return { src, start, end, tokens, depths, bracketMap, lineStarts: ls, lineOffset, firstLineColumnOffset, fileInfo: null };
}

function readExprEnd(stream, startIdx, options = {}) {
  const { tokens, bracketMap, src } = stream;
  const stopAtComma = Boolean(options.stopAtComma);
  let lastIdx = startIdx - 1;
  for (let i = startIdx; i < tokens.length; i++) {
    const t = tokens[i];
    const v = t.value;
    if (t.type === 'punct') {
      if (OPEN_BRACKETS.has(v) && bracketMap.has(i)) {
        i = bracketMap.get(i);
        lastIdx = i;
        continue;
      }
      if (CLOSE_BRACKETS.has(v)) break;
      if (v === ';') break;
      if (v === ',' && stopAtComma) break;
    }
    if (i > startIdx && lastIdx >= startIdx) {
      const prev = tokens[lastIdx];
      const prevCanEnd = (prev.type === 'string' || prev.type === 'template' || prev.type === 'num' || prev.type === 'regex')
        || (prev.type === 'ident' && !NON_ENDING_KEYWORDS.has(prev.value))
        || prev.value === ')' || prev.value === ']' || prev.value === '}' || prev.value === '++' || prev.value === '--';
      const nextContinues = t.type === 'template' || CONTINUATION_VALUES.has(v);
      if (prevCanEnd && !nextContinues && t.line > prev.endLine) break;
    }
    lastIdx = i;
  }
  return lastIdx;
}

function splitTokenRange(stream, s, e, sepValue, baseDepth) {
  const slices = [];
  let segStart = s;
  for (let i = s; i <= e + 1; i++) {
    if (i === e + 1 || (stream.tokens[i].value === sepValue && stream.depths[i] === baseDepth)) {
      if (segStart <= i - 1) slices.push([segStart, i - 1]);
      segStart = i + 1;
    }
  }
  return slices;
}

function dottedKeyFromTokens(tokens, s, e) {
  let out = '';
  for (let i = s; i <= e; i++) {
    const v = tokens[i].value;
    if (v === '?.') out += '.';
    else out += v;
  }
  return out;
}

function isMemberChainSlice(tokens, s, e) {
  if (s > e) return false;
  let i = s;
  if (tokens[i].type !== 'ident') return false;
  i += 1;
  while (i <= e) {
    if (tokens[i].value !== '.' && tokens[i].value !== '?.') return false;
    i += 1;
    if (i > e || tokens[i].type !== 'ident') return false;
    i += 1;
  }
  return true;
}

function extractParamInfo(stream, s, e) {
  const names = [];
  const segments = [];
  if (s <= e) {
    const slices = splitTokenRange(stream, s, e, ',', stream.depths[s]);
    for (const [a, b] of slices) {
      const segTokens = stream.tokens.slice(a, b + 1);
      let cut = b + 1;
      for (let i = a; i <= b; i++) {
        const v = stream.tokens[i].value;
        if ((v === ':' || v === '=') && stream.depths[i] === stream.depths[a]) {
          cut = i;
          break;
        }
      }
      const head = segTokens.slice(0, cut - a);
      const segNames = [];
      for (let k = 0; k < head.length; k++) {
        const t = head[k];
        if (t.type === 'ident' && !JS_KEYWORDS_NON_VAR.has(t.value)) {
          if (head[k - 1] && head[k - 1].value === '.') continue;
          segNames.push(t.value);
        }
      }
      for (const n of segNames) if (!names.includes(n)) names.push(n);
      segments.push({
        text: stream.src.slice(stream.tokens[a].start, stream.tokens[b].end).trim(),
        names: segNames,
      });
    }
  }
  return { names, segments };
}

function parseLiteralSliceValue(stream, a, b) {
  const { tokens, bracketMap, src } = stream;
  if (a > b) return { kind: 'empty' };
  if (a === b) {
    const t = tokens[a];
    if (t.type === 'string') return { kind: 'literal', value: t.cooked };
    if (t.type === 'num') {
      const n = Number(t.value);
      if (Number.isFinite(n)) return { kind: 'literal', value: n };
    }
    if (t.value === 'true') return { kind: 'literal', value: true };
    if (t.value === 'false') return { kind: 'literal', value: false };
    if (t.value === 'null') return { kind: 'literal', value: null };
  }
  if (tokens[a].value === '{' && bracketMap.get(a) === b) {
    const props = {};
    const slices = splitTokenRange(stream, a + 1, b - 1, ',', stream.depths[a] + 1);
    for (const [pa, pb] of slices) {
      if (tokens[pa].value === '...') continue;
      let colon = -1;
      for (let i = pa + 1; i <= pb; i++) {
        if (tokens[i].value === ':' && stream.depths[i] === stream.depths[a] + 1) {
          colon = i;
          break;
        }
      }
      const keyTok = tokens[pa];
      const key = keyTok.type === 'string' ? keyTok.cooked : keyTok.value;
      if (colon !== -1) {
        props[key] = parseLiteralSliceValue(stream, colon + 1, pb);
      } else if (pa === pb && keyTok.type === 'ident') {
        props[key] = { kind: 'ref', name: key };
      }
    }
    return { kind: 'object', props };
  }
  if (tokens[a].value === '[' && bracketMap.get(a) === b) {
    return { kind: 'array', items: parseArrayLiteralInfo(stream, a).elements };
  }
  return { kind: 'expr', text: src.slice(tokens[a].start, tokens[b].end).trim().slice(0, 100) };
}

function parseArrayLiteralInfo(stream, openIdx) {
  const closeIdx = stream.bracketMap.get(openIdx);
  if (closeIdx === undefined) return null;
  const baseDepth = stream.depths[openIdx] + 1;
  const slices = splitTokenRange(stream, openIdx + 1, closeIdx - 1, ',', baseDepth);
  const elements = slices.map(([a, b]) => parseLiteralSliceValue(stream, a, b));
  return {
    length: elements.length,
    elements,
    openLine: stream.tokens[openIdx].line,
    start: stream.tokens[openIdx].start,
    end: stream.tokens[closeIdx].end,
  };
}

function parseObjectKeyCount(stream, openIdx) {
  const closeIdx = stream.bracketMap.get(openIdx);
  if (closeIdx === undefined) return null;
  const slices = splitTokenRange(stream, openIdx + 1, closeIdx - 1, ',', stream.depths[openIdx] + 1);
  return slices.filter(([a]) => stream.tokens[a].value !== '...').length;
}

function stripOuterParens(stream, s, e) {
  let a = s;
  let b = e;
  while (a < b && stream.tokens[a].value === '(' && stream.bracketMap.get(a) === b) {
    a += 1;
    b -= 1;
  }
  return [a, b];
}

function findFunctionBodyBrace(stream, closeParen) {
  const { tokens, bracketMap } = stream;
  let k = closeParen + 1;
  if (!tokens[k]) return -1;
  if (tokens[k].value === '{') return k;
  if (tokens[k].value !== ':') return -1;
  k += 1;
  while (k < tokens.length && k < closeParen + 80) {
    const v = tokens[k].value;
    if (tokens[k].type === 'punct' && v === ';') return -1;
    if (tokens[k].type === 'punct' && v === '{') {
      const prev = tokens[k - 1];
      if (prev && (prev.value === ':' || prev.value === '|' || prev.value === '&' || prev.value === '=')) {
        if (!bracketMap.has(k)) return -1;
        k = bracketMap.get(k) + 1;
        continue;
      }
      return k;
    }
    if (tokens[k].type === 'punct' && (v === '(' || v === '[') && bracketMap.has(k)) {
      k = bracketMap.get(k) + 1;
      continue;
    }
    k += 1;
  }
  return -1;
}

function buildScopesAndFunctions(stream) {
  const { tokens, bracketMap, src } = stream;
  const functions = [];

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'ident') continue;
    if (t.value === 'function') {
      let j = i + 1;
      if (tokens[j] && tokens[j].value === '*') j += 1;
      let name = null;
      if (tokens[j] && tokens[j].type === 'ident') {
        name = tokens[j].value;
        j += 1;
      }
      if (!tokens[j] || tokens[j].value !== '(' || !bracketMap.has(j)) continue;
      const closeParen = bracketMap.get(j);
      const openBrace = findFunctionBodyBrace(stream, closeParen);
      if (openBrace < 0 || !tokens[openBrace] || !bracketMap.has(openBrace)) continue;
      const closeBrace = bracketMap.get(openBrace);
      const paramInfo = extractParamInfo(stream, j + 1, closeParen - 1);

      let calleeKey = name;
      let simpleName = name;
      let declKind = null;
      if (tokens[i - 1] && tokens[i - 1].value === '=') {
        const endLhs = i - 2;
        let cur = endLhs;
        while (cur - 2 >= 0 && (tokens[cur - 1].value === '.' || tokens[cur - 1].value === '?.') && tokens[cur - 2].type === 'ident') {
          cur -= 2;
        }
        if (endLhs >= cur && endLhs >= 0) {
          calleeKey = dottedKeyFromTokens(tokens, cur, endLhs);
          simpleName = tokens[endLhs].value;
          const beforeLhs = tokens[cur - 1];
          if (beforeLhs && (beforeLhs.value === 'const' || beforeLhs.value === 'let' || beforeLhs.value === 'var')) {
            declKind = beforeLhs.value;
          }
        }
      }

      functions.push({
        uid: `${src.length}:${t.start}:fn`,
        kind: 'function',
        name: simpleName,
        calleeKey,
        declKind,
        paramNames: paramInfo.names,
        paramSegments: paramInfo.segments,
        start: t.start,
        end: tokens[closeBrace].end,
        bodyStart: tokens[openBrace].end,
        bodyEnd: tokens[closeBrace].start,
        bodyTokenStart: openBrace + 1,
        bodyTokenEnd: closeBrace - 1,
        tokenStart: i,
        tokenEnd: closeBrace,
        returnSpans: [],
        stream,
      });
    } else if (t.value === '=>') {
      let paramNames = [];
      let paramSegments = [];
      let fnStart = i;
      const prev = tokens[i - 1];
      if (prev && prev.value === ')' && bracketMap.has(i - 1)) {
        const openParen = bracketMap.get(i - 1);
        const pi = extractParamInfo(stream, openParen + 1, i - 2);
        paramNames = pi.names;
        paramSegments = pi.segments;
        fnStart = tokens[openParen].start;
      } else if (prev && prev.type === 'ident') {
        paramNames = [prev.value];
        paramSegments = [{ text: prev.value, names: [prev.value] }];
        fnStart = prev.start;
      }
      const bodyFirst = i + 1;
      if (!tokens[bodyFirst]) continue;
      let bodyStart;
      let bodyEnd;
      let bodyTokenStart;
      let bodyTokenEnd;
      let endOffset;
      let concise = false;
      if (tokens[bodyFirst].value === '{' && bracketMap.has(bodyFirst)) {
        const closeBrace = bracketMap.get(bodyFirst);
        bodyStart = tokens[bodyFirst].end;
        bodyEnd = tokens[closeBrace].start;
        bodyTokenStart = bodyFirst + 1;
        bodyTokenEnd = closeBrace - 1;
        endOffset = tokens[closeBrace].end;
      } else {
        concise = true;
        const endIdx = readExprEnd(stream, bodyFirst, { stopAtComma: true });
        bodyTokenStart = bodyFirst;
        bodyTokenEnd = Math.max(bodyFirst, endIdx);
        bodyStart = tokens[bodyFirst].start;
        bodyEnd = tokens[bodyTokenEnd].end;
        endOffset = tokens[bodyTokenEnd].end;
      }
      functions.push({
        uid: `${src.length}:${t.start}:arrow`,
        kind: 'arrow',
        concise,
        name: null,
        calleeKey: null,
        paramNames,
        paramSegments,
        start: fnStart,
        end: endOffset,
        bodyStart,
        bodyEnd,
        bodyTokenStart,
        bodyTokenEnd,
        tokenStart: i,
        tokenEnd: bodyFirst,
        returnSpans: [],
        stream,
      });
    }
  }

  functions.sort((a, b) => (a.start - b.start) || (b.end - a.end));

  for (const fn of functions) {
    const nested = functions.filter((other) => other !== fn && other.start >= fn.bodyStart && other.end <= fn.bodyEnd);
    const spans = [];
    if (fn.concise) {
      spans.push({
        tokenStart: fn.bodyTokenStart,
        tokenEnd: fn.bodyTokenEnd,
        start: fn.bodyStart,
        end: fn.bodyEnd,
        line: fn.stream.tokens[fn.bodyTokenStart] ? fn.stream.tokens[fn.bodyTokenStart].line : 1,
      });
    } else {
      const st = fn.stream;
      for (let r = fn.bodyTokenStart; r <= fn.bodyTokenEnd && r < st.tokens.length; r++) {
        const tok = st.tokens[r];
        if (tok.type !== 'ident' || tok.value !== 'return') continue;
        if (nested.some((nf) => tok.start >= nf.start && tok.start < nf.end)) continue;
        const endIdx = readExprEnd(st, r + 1, { stopAtComma: false });
        if (endIdx >= r + 1) {
          spans.push({
            tokenStart: r + 1,
            tokenEnd: endIdx,
            start: st.tokens[r + 1].start,
            end: st.tokens[endIdx].end,
            line: tok.line,
          });
        }
      }
    }
    fn.returnSpans = spans;
  }

  const scopes = [{ id: 0, start: 0, end: src.length, params: [], parentId: -1 }];
  const fnScopes = functions.map((fn) => ({
    id: scopes.length + 0,
    start: fn.start,
    end: fn.end,
    params: fn.paramNames.slice(),
    parentId: 0,
    fn,
  }));
  for (const s of fnScopes) {
    s.id = scopes.length;
    scopes.push(s);
  }
  const sorted = scopes.slice().sort((a, b) => (a.start - b.start) || (b.end - a.end));
  const stack = [scopes[0]];
  for (const sc of sorted) {
    if (sc.id === 0) continue;
    while (stack.length > 1) {
      const top = stack[stack.length - 1];
      if (sc.start >= top.start && sc.end <= top.end) break;
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    sc.parentId = parent ? parent.id : 0;
    stack.push(sc);
  }

  for (const fn of functions) {
    const ownScope = scopes.find((s) => s.fn === fn);
    fn.scopeId = ownScope ? ownScope.id : 0;
  }

  return { functions, scopes };
}

function scopeAtOffset(scopes, offset) {
  let best = scopes[0];
  for (let i = 1; i < scopes.length; i++) {
    const s = scopes[i];
    if (s.start <= offset && offset <= s.end && s.start >= best.start) best = s;
  }
  return best;
}

function collectVarAssignments(stream, scopes) {
  const { tokens, depths } = stream;
  const assignments = [];
  for (let i = 1; i < tokens.length; i++) {
    const op = tokens[i].value;
    if (tokens[i].type !== 'punct' || (op !== '=' && op !== '+=')) continue;
    const baseDepth = depths[i];

    let cur = -1;
    let declKind = null;
    for (let j = i - 1; j >= 0 && j > i - 200; j--) {
      const t = tokens[j];
      if (t.type === 'punct' && t.value === ';' && depths[j] <= baseDepth) break;
      if (t.type === 'punct' && t.value === '=' && depths[j] === baseDepth) break;
      if (t.type === 'ident' && (t.value === 'const' || t.value === 'let' || t.value === 'var')) {
        if (tokens[j + 1] && tokens[j + 1].type === 'ident' && j + 1 < i) {
          cur = j + 1;
          declKind = t.value;
        }
        break;
      }
      if (t.type === 'ident' && (t.value === 'return' || t.value === 'if' || t.value === 'for' || t.value === 'while')) break;
    }

    let isMember = false;
    if (cur === -1) {
      if (tokens[i - 1].type !== 'ident') continue;
      const endLhs = i - 1;
      cur = endLhs;
      while (cur - 2 >= 0 && (tokens[cur - 1].value === '.' || tokens[cur - 1].value === '?.') && tokens[cur - 2].type === 'ident') {
        cur -= 2;
      }
      isMember = cur < endLhs;
      if (isMember && tokens[cur - 1] && tokens[cur - 1].value === '.') continue;
      if (tokens[cur - 1] && (tokens[cur - 1].value === 'const' || tokens[cur - 1].value === 'let' || tokens[cur - 1].value === 'var')) {
        declKind = tokens[cur - 1].value;
      }
    }
    const key = isMember
      ? dottedKeyFromTokens(tokens, cur, i - 1)
      : tokens[cur].value;
    if (!isMember && JS_KEYWORDS_NON_VAR.has(key)) continue;

    const rs = i + 1;
    if (rs >= tokens.length) continue;
    const re = readExprEnd(stream, rs, { stopAtComma: true });
    if (re < rs) continue;
    const posOffset = tokens[cur].start;
    const scopeId = isMember ? 0 : scopeAtOffset(scopes, posOffset).id;
    assignments.push({
      key,
      kind: isMember ? 'member' : 'var',
      op,
      declKind,
      posOffset,
      scopeId,
      rhsTokenStart: rs,
      rhsTokenEnd: re,
      start: tokens[rs].start,
      end: tokens[re].end,
      line: tokens[cur].line,
      stream,
    });
  }
  return assignments;
}

function collectImports(stream) {
  const { tokens } = stream;
  const imports = new Map();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== 'ident' || tokens[i].value !== 'import') continue;
    if (tokens[i + 1] && tokens[i + 1].value === '(') continue;
    let j = i + 1;
    let fromString = null;
    while (j < tokens.length && j < i + 60) {
      if (tokens[j].value === ';') break;
      if (tokens[j].type === 'string') {
        fromString = tokens[j].cooked;
        break;
      }
      j += 1;
    }
    if (!fromString || !fromString.startsWith('.')) continue;
    j = i + 1;
    if (tokens[j] && tokens[j].value === 'type') j += 1;
    if (tokens[j] && tokens[j].type === 'string') continue;
    if (tokens[j] && tokens[j].type === 'ident' && tokens[j].value !== 'from') {
      imports.set(tokens[j].value, { specifier: fromString, exportName: 'default' });
      j += 1;
      if (tokens[j] && tokens[j].value === ',') j += 1;
    }
    if (tokens[j] && tokens[j].value === '*') {
      if (tokens[j + 1] && tokens[j + 1].value === 'as' && tokens[j + 2]) {
        imports.set(tokens[j + 2].value, { specifier: fromString, exportName: '*', namespace: true });
      }
    } else if (tokens[j] && tokens[j].value === '{') {
      j += 1;
      while (j < tokens.length && tokens[j].value !== '}') {
        if (tokens[j].type === 'ident' && tokens[j].value !== 'type') {
          const exportName = tokens[j].value;
          let localName = exportName;
          if (tokens[j + 1] && tokens[j + 1].value === 'as' && tokens[j + 2]) {
            localName = tokens[j + 2].value;
            j += 2;
          }
          imports.set(localName, { specifier: fromString, exportName });
        }
        j += 1;
      }
    }
  }
  return imports;
}

function collectLoopsFromStream(stream, fileInfo) {
  const { tokens, bracketMap } = stream;
  const loops = [];

  const makeBody = (afterIdx) => {
    if (!tokens[afterIdx]) return null;
    if (tokens[afterIdx].value === '{' && bracketMap.has(afterIdx)) {
      const close = bracketMap.get(afterIdx);
      return { bodyStart: tokens[afterIdx].end, bodyEnd: tokens[close].start, fullEnd: tokens[close].end };
    }
    const lastIdx = readExprEnd(stream, afterIdx, { stopAtComma: false });
    if (lastIdx < afterIdx) return null;
    return { bodyStart: tokens[afterIdx].start, bodyEnd: tokens[lastIdx].end, fullEnd: tokens[lastIdx].end };
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'ident' && t.value === 'for') {
      if (!tokens[i + 1] || tokens[i + 1].value !== '(' || !bracketMap.has(i + 1)) continue;
      const closeParen = bracketMap.get(i + 1);
      const body = makeBody(closeParen + 1);
      if (!body) continue;
      const hs = i + 2;
      const he = closeParen - 1;
      const baseDepth = stream.depths[i + 1] + 1;
      let ofIdx = -1;
      let inIdx = -1;
      const semis = [];
      for (let k = hs; k <= he; k++) {
        if (stream.depths[k] !== baseDepth) continue;
        if (tokens[k].value === 'of') ofIdx = k;
        else if (tokens[k].value === 'in') inIdx = k;
        else if (tokens[k].value === ';') semis.push(k);
      }

      if (ofIdx !== -1 || inIdx !== -1) {
        const sepIdx = ofIdx !== -1 ? ofIdx : inIdx;
        const kind = ofIdx !== -1 ? 'for-of' : 'for-in';
        let varPatternText = srcSlice(stream, hs, sepIdx - 1).replace(/^(?:const|let|var)\s+/, '').trim();
        const varNames = varNamesFromPatternText(varPatternText);
        const sourceStream = sepIdx + 1 <= he ? stream : null;
        const sRange = sepIdx + 1 <= he ? [sepIdx + 1, he] : [0, -1];
        loops.push({
          stream,
          fileInfo,
          kind,
          fullStart: t.start,
          fullEnd: body.fullEnd,
          bodyStart: body.bodyStart,
          bodyEnd: body.bodyEnd,
          line: t.line,
          column: t.column,
          varPatternText,
          loopVarNames: varNames,
          sourceText: varPatternText && sRange[0] <= sRange[1] ? srcSlice(stream, sRange[0], sRange[1]).trim() : '',
          sourceStream,
          sourceStartIdx: sRange[0],
          sourceEndIdx: sRange[1],
          numericFor: null,
        });
      } else if (semis.length >= 2) {
        const s1 = semis[0];
        const s2 = semis[1];
        loops.push({
          stream,
          fileInfo,
          kind: 'for',
          fullStart: t.start,
          fullEnd: body.fullEnd,
          bodyStart: body.bodyStart,
          bodyEnd: body.bodyEnd,
          line: t.line,
          column: t.column,
          varPatternText: '',
          loopVarNames: [],
          sourceText: srcSlice(stream, hs, he).trim(),
          sourceStream: null,
          sourceStartIdx: 0,
          sourceEndIdx: -1,
          numericFor: {
            init: [hs, s1 - 1],
            cond: [s1 + 1, s2 - 1],
            update: [s2 + 1, he],
            headerText: srcSlice(stream, hs, he).trim(),
          },
        });
      }
    } else if (t.type === 'ident' && t.value === 'while') {
      if (!tokens[i + 1] || tokens[i + 1].value !== '(' || !bracketMap.has(i + 1)) continue;
      const closeParen = bracketMap.get(i + 1);
      const body = makeBody(closeParen + 1);
      if (!body) continue;
      loops.push({
        stream,
        fileInfo,
        kind: 'while',
        fullStart: t.start,
        fullEnd: body.fullEnd,
        bodyStart: body.bodyStart,
        bodyEnd: body.bodyEnd,
        line: t.line,
        column: t.column,
        varPatternText: '',
        loopVarNames: [],
        sourceText: srcSlice(stream, i + 2, closeParen - 1).trim(),
        sourceStream: null,
        sourceStartIdx: 0,
        sourceEndIdx: -1,
        numericFor: null,
      });
    } else if (t.type === 'ident' && (t.value === 'map' || t.value === 'forEach' || t.value === 'flatMap')) {
      if (!tokens[i - 1] || tokens[i - 1].value !== '.' || !tokens[i + 1] || tokens[i + 1].value !== '(' || !bracketMap.has(i + 1)) continue;
      const closeCall = bracketMap.get(i + 1);
      const argBaseDepth = stream.depths[i + 1] + 1;
      const argSlices = splitTokenRange(stream, i + 2, closeCall - 1, ',', argBaseDepth);
      if (argSlices.length === 0) continue;
      const [argA, argB] = argSlices[0];

      let bodyStart = null;
      let bodyEnd = null;
      let varPatternText = '';
      let loopVarNames = [];

      let fnIdx = argA;
      if (tokens[fnIdx] && tokens[fnIdx].value === 'async') fnIdx += 1;
      if (tokens[fnIdx] && tokens[fnIdx].value === 'function') {
        let p = fnIdx + 1;
        if (tokens[p] && tokens[p].value === '*') p += 1;
        if (tokens[p] && tokens[p].type === 'ident' && tokens[p + 1] && tokens[p + 1].value === '(') p += 1;
        if (tokens[p] && tokens[p].value === '(' && bracketMap.has(p)) {
          const cp = bracketMap.get(p);
          const pi = extractParamInfo(stream, p + 1, cp - 1);
          loopVarNames = pi.names;
          varPatternText = pi.segments.map((s) => s.text).join(', ');
          const brace = cp + 1;
          if (tokens[brace] && tokens[brace].value === '{' && bracketMap.has(brace)) {
            const cb = bracketMap.get(brace);
            bodyStart = tokens[brace].end;
            bodyEnd = tokens[cb].start;
          }
        }
      } else {
        let arrowIdx = -1;
        for (let k = argA; k <= argB; k++) {
          if (tokens[k].value === '=>' && stream.depths[k] === argBaseDepth) {
            arrowIdx = k;
            break;
          }
        }
        if (arrowIdx !== -1) {
          if (tokens[arrowIdx - 1] && tokens[arrowIdx - 1].value === ')' && bracketMap.has(arrowIdx - 1)) {
            const op = bracketMap.get(arrowIdx - 1);
            const pi = extractParamInfo(stream, op + 1, arrowIdx - 2);
            loopVarNames = pi.names;
            varPatternText = pi.segments.map((s) => s.text).join(', ');
          } else if (tokens[arrowIdx - 1]) {
            varPatternText = tokens[arrowIdx - 1].value;
            loopVarNames = [varPatternText];
          }
          const bStartTok = arrowIdx + 1;
          if (tokens[bStartTok] && tokens[bStartTok].value === '{' && bracketMap.has(bStartTok)) {
            const cb = bracketMap.get(bStartTok);
            bodyStart = tokens[bStartTok].end;
            bodyEnd = tokens[cb].start;
          } else if (bStartTok <= argB) {
            bodyStart = tokens[bStartTok].start;
            bodyEnd = tokens[argB].end;
          }
        }
      }
      if (bodyStart === null || bodyEnd === null || bodyEnd < bodyStart) continue;

      const recvEnd = i - 2;
      if (recvEnd < 0) continue;
      const recvStart = findReceiverStart(stream, recvEnd);
      loops.push({
        stream,
        fileInfo,
        kind: t.value,
        fullStart: tokens[recvStart].start,
        fullEnd: tokens[closeCall].end,
        bodyStart,
        bodyEnd,
        line: t.line,
        column: t.column,
        varPatternText,
        loopVarNames,
        sourceText: srcSlice(stream, recvStart, recvEnd).trim(),
        sourceStream: stream,
        sourceStartIdx: recvStart,
        sourceEndIdx: recvEnd,
        numericFor: null,
      });
    }
  }
  return loops;
}

function srcSlice(stream, s, e) {
  if (s > e) return '';
  return stream.src.slice(stream.tokens[s].start, stream.tokens[e].end);
}

function varNamesFromPatternText(text) {
  const cleaned = text.replace(/:[^=\]]+(?=\s*=|\s*$|\s*,|\s*\])/g, '');
  const m = cleaned.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) || [];
  return m.filter((x) => !JS_KEYWORDS_NON_VAR.has(x));
}

function findReceiverStart(stream, endIdx) {
  const { tokens, bracketMap } = stream;
  let cur = endIdx;
  let guard = 0;
  while (cur >= 0 && guard++ < 200) {
    const t = tokens[cur];
    if (t.type === 'punct' && (t.value === ')' || t.value === ']')) {
      const openIdx = bracketMap.get(cur);
      if (openIdx === undefined) break;
      cur = openIdx;
      if (t.value === ')' && cur > 0 && (tokens[cur - 1].type === 'ident' || tokens[cur - 1].value === ')' || tokens[cur - 1].value === ']')) {
        cur = cur - 1;
        continue;
      }
    }
    if (cur - 1 >= 0 && (tokens[cur - 1].value === '.' || tokens[cur - 1].value === '?.')) {
      cur = cur - 2;
      continue;
    }
    break;
  }
  return Math.max(0, cur);
}

function collectAllStreams(fileInfo, src) {
  const root = makeStream(src, 0, src.length, fileInfo.lineOffset, fileInfo.firstLineColumnOffset, fileInfo.lineStarts);
  root.fileInfo = fileInfo;
  const streams = [root];
  const queue = [root];
  while (queue.length) {
    const st = queue.shift();
    for (const tok of st.tokens) {
      if (tok.type !== 'template') continue;
      for (const span of tok.exprSpans) {
        const est = makeStream(src, span.start, span.end, fileInfo.lineOffset, fileInfo.firstLineColumnOffset, fileInfo.lineStarts);
        est.fileInfo = fileInfo;
        streams.push(est);
        queue.push(est);
      }
    }
  }
  return { root, streams };
}

function createFileInfo(entry) {
  const src = entry.source;
  const lineStarts = buildLineStarts(src);
  const fileInfo = {
    file: entry.file,
    source: src,
    lineStarts,
    lineOffset: entry.lineOffset || 0,
    firstLineColumnOffset: entry.firstLineColumnOffset || 0,
    lineOffsetAtStart: (entry.lineOffset || 0),
    rootStream: null,
    streams: [],
    scopes: [],
    functions: [],
    functionsByKey: new Map(),
    varAssignments: [],
    memberAssignments: [],
    imports: new Map(),
    exports: new Map(),
    loops: [],
    rawLoops: [],
    createElementCount: 0,
    createElementNSCount: 0,
  };
  const { root, streams } = collectAllStreams(fileInfo, src);
  fileInfo.rootStream = root;
  fileInfo.streams = streams;

  const scopeFn = buildScopesAndFunctions(root);
  fileInfo.functions = scopeFn.functions;
  fileInfo.scopes = scopeFn.scopes;
  for (const fn of fileInfo.functions) {
    fn.fileInfo = fileInfo;
    if (fn.calleeKey) {
      if (!fileInfo.functionsByKey.has(fn.calleeKey)) fileInfo.functionsByKey.set(fn.calleeKey, []);
      fileInfo.functionsByKey.get(fn.calleeKey).push(fn);
    }
  }

  fileInfo.varAssignments = collectVarAssignments(root, fileInfo.scopes);
  for (const a of fileInfo.varAssignments) {
    a.fileInfo = fileInfo;
    if (a.kind === 'member') fileInfo.memberAssignments.push(a);
  }

  fileInfo.imports = collectImports(root);
  for (const a of fileInfo.varAssignments) {
    if (a.declKind === 'const' && a.scopeId === 0 && !fileInfo.exports.has(a.key)) {
      fileInfo.exports.set(a.key, a);
    }
  }
  for (const fn of fileInfo.functions) {
    if (fn.name && fn.calleeKey === fn.name) {
      const beforeTok = root.tokens[fn.tokenStart - 1];
      if (beforeTok && beforeTok.value === 'export' && !fileInfo.exports.has(fn.name)) {
        fileInfo.exports.set(fn.name, { functionDef: fn });
      }
    }
  }

  for (const st of streams) {
    for (let i = 0; i < st.tokens.length; i++) {
      const tok = st.tokens[i];
      if (tok.type === 'ident' && tok.value === 'createElement' && st.tokens[i - 1] && st.tokens[i - 1].value === '.') {
        fileInfo.createElementCount += 1;
      }
      if (tok.type === 'ident' && tok.value === 'createElementNS' && st.tokens[i - 1] && st.tokens[i - 1].value === '.') {
        fileInfo.createElementNSCount += 1;
      }
    }
    fileInfo.rawLoops.push(...collectLoopsFromStream(st, fileInfo));
  }
  return fileInfo;
}

function resolveModuleFile(fromFile, specifier, fileMap) {
  const fromDir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
  const baseParts = (fromDir ? fromDir + '/' : '').split('/').concat(specifier.split('/'));
  const normParts = [];
  for (const p of baseParts) {
    if (!p || p === '.') continue;
    if (p === '..') normParts.pop();
    else normParts.push(p);
  }
  const base = normParts.join('/');
  const candidates = [
    base,
    `${base}.ts`, `${base}.js`, `${base}.mjs`, `${base}.mts`,
    `${base}/index.ts`, `${base}/index.js`, `${base}/index.mjs`,
  ];
  if (/\.[cm]?js$/.test(base)) candidates.push(base.replace(/\.([cm]?)js$/, '.ts'));
  for (const c of candidates) {
    if (fileMap.has(c)) return fileMap.get(c);
  }
  return null;
}

function resolveVarAssignmentsByName(name, posOffset, fileInfo, project, visited, out, depth) {
  if (depth > 10) return;
  const scopes = fileInfo.scopes;
  let scope = scopeAtOffset(scopes, posOffset);
  while (scope) {
    const local = fileInfo.varAssignments.filter((a) => a.kind === 'var' && a.key === name && a.scopeId === scope.id);
    if (local.length > 0) {
      for (const a of local) {
        const idKey = `va:${a.fileInfo.file}:${a.posOffset}:${a.rhsTokenStart}`;
        if (visited.has(idKey)) continue;
        visited.add(idKey);
        out.push(a);
      }
      return;
    }
    if (scope.params.includes(name)) return;
    if (scope.id === 0) break;
    scope = scopes.find((s) => s.id === scope.parentId) || null;
  }

  const imp = fileInfo.imports.get(name);
  if (imp && !imp.namespace) {
    const target = resolveModuleFile(fileInfo.file, imp.specifier, project.fileMap);
    if (target) {
      const exp = target.exports.get(imp.exportName);
      if (exp && exp.stream) {
        out.push(exp);
      } else {
        const list = target.varAssignments.filter((a) => a.kind === 'var' && a.key === imp.exportName && a.scopeId === 0);
        for (const a of list) out.push(a);
      }
      if (exp && exp.functionDef) {
        // handled by function lookup path, not var assignment
      }
    }
  }
}

function resolveMemberAssignments(key, fileInfo, project) {
  const local = fileInfo.memberAssignments.filter((a) => a.key === key);
  if (local.length) return local;
  return project.memberVarIndex.get(key) || [];
}

function stripTsAssertionSuffix(stream, s, e) {
  const { tokens, depths } = stream;
  let end = e;
  while (end > s && (tokens[end].value === '!' || tokens[end].value === 'const')) {
    if (tokens[end].value === 'const' && tokens[end - 1] && tokens[end - 1].value === 'as') {
      end -= 2;
      continue;
    }
    if (tokens[end].value === '!') {
      end -= 1;
      continue;
    }
    break;
  }
  for (let k = s; k <= end; k++) {
    if ((tokens[k].value === 'as' || tokens[k].value === 'satisfies') && depths[k] === depths[s]) {
      end = k - 1;
      break;
    }
  }
  return end;
}

function resolveArrayRef(stream, s, e, posOffset, project, depth = 0) {
  if (depth > 8 || !stream || s > e) return null;
  [s, e] = stripOuterParens(stream, s, e);
  e = stripTsAssertionSuffix(stream, s, e);
  if (s > e) return null;
  const { tokens, bracketMap } = stream;
  const fileInfo = stream.fileInfo;

  if (tokens[s].value === '[' && bracketMap.get(s) === e) {
    const info = parseArrayLiteralInfo(stream, s);
    if (!info) return null;
    return {
      exactLength: info.length,
      upperBound: info.length,
      kind: 'literal-array',
      elements: info.elements,
      evidenceFile: fileInfo.file,
      evidenceLine: info.openLine,
      detail: `数组字面量长度=${info.length}`,
    };
  }

  if (tokens[e].value === ')' && bracketMap.has(e)) {
    const openParen = bracketMap.get(e);
    if (openParen >= s + 2 && tokens[openParen - 1].type === 'ident'
      && (tokens[openParen - 2].value === '.' || tokens[openParen - 2].value === '?.')) {
      const method = tokens[openParen - 1].value;
      if (method === 'filter' || method === 'slice') {
        const base = resolveArrayRef(stream, s, openParen - 3, posOffset, project, depth + 1);
        if (base) {
          if (method === 'filter') {
            return {
              exactLength: null,
              upperBound: base.upperBound,
              kind: 'filtered-array',
              elements: base.elements,
              evidenceFile: base.evidenceFile,
              evidenceLine: base.evidenceLine,
              detail: `filter 结果长度取决于运行时条件${base.upperBound != null ? `，上界取源数组长度 ${base.upperBound}` : '且上界未知'}`,
            };
          }
          const args = splitTokenRange(stream, openParen + 1, e - 1, ',', stream.depths[openParen] + 1);
          const nums = args.map(([a, b]) => (a === b && tokens[a].type === 'num' ? Number(tokens[a].value) : null));
          if (base.exactLength != null && (nums[0] != null || nums[0] === 0 || nums[0] === null)) {
            const len = base.exactLength;
            const startIdx = nums[0] == null ? 0 : (nums[0] < 0 ? Math.max(0, len + nums[0]) : Math.min(len, nums[0]));
            const endIdx = nums[1] == null ? len : (nums[1] < 0 ? Math.max(0, len + nums[1]) : Math.min(len, nums[1]));
            const sliced = Math.max(0, endIdx - startIdx);
            return {
              exactLength: sliced,
              upperBound: sliced,
              kind: 'array-slice',
              elements: base.elements,
              evidenceFile: fileInfo.file,
              evidenceLine: stream.tokens[s].line,
              detail: `slice 静态范围长度=${sliced}`,
            };
          }
          return {
            exactLength: null,
            upperBound: base.upperBound,
            kind: 'slice-array',
            elements: base.elements,
            evidenceFile: base.evidenceFile,
            evidenceLine: base.evidenceLine,
            detail: 'slice 参数非静态字面量',
          };
        }
      }
    }
  }

  if (isMemberChainSlice(tokens, s, e)) {
    const key = dottedKeyFromTokens(tokens, s, e);
    if (!key.includes('.')) {
      const visited = new Set();
      const list = [];
      resolveVarAssignmentsByName(key, posOffset, fileInfo, project, visited, list, depth);
      for (const a of list) {
        if (hasArrayMutation(a.fileInfo, a.key)) {
          return {
            exactLength: null,
            upperBound: null,
            kind: 'mutated-array',
            elements: [],
            evidenceFile: a.fileInfo.file,
            evidenceLine: a.line,
            detail: `${key} 声明后被 push/unshift/splice/pop/shift 动态修改，初始字面量长度不能代表循环长度`,
          };
        }
        const r = resolveArrayRef(a.stream, a.rhsTokenStart, a.rhsTokenEnd, a.posOffset, project, depth + 1);
        if (r) {
          let kind = a.declKind === 'const' ? 'const-array' : (a.op === '+=' ? 'accumulated-array' : 'var-array');
          if (a.stream.fileInfo !== fileInfo || project.isImportAssignment(a, fileInfo)) kind = 'imported-const-array';
          return {
            ...r,
            kind: r.kind === 'filtered-array' || r.kind === 'slice-array' ? r.kind : kind,
            elements: r.elements,
            evidenceFile: r.evidenceFile,
            evidenceLine: r.evidenceLine,
            detail: `${key}（声明 ${a.declKind || a.kind}，第 ${a.line} 行）: ${r.detail}`,
          };
        }
      }
    } else {
      const list = resolveMemberAssignments(key, fileInfo, project);
      for (const a of list) {
        const r = resolveArrayRef(a.stream, a.rhsTokenStart, a.rhsTokenEnd, a.posOffset, project, depth + 1);
        if (r) {
          return {
            ...r,
            kind: r.kind === 'filtered-array' ? r.kind : 'property-array',
            detail: `属性 ${key} 赋值数组（${a.fileInfo.file}:${a.line}）: ${r.detail}`,
          };
        }
      }
    }
  }

  return null;
}

function computeNumericCount(initVal, limitNum, op, step) {
  if (step === 0) return null;
  if (op === '<' && step > 0) return Math.max(0, Math.ceil((limitNum - initVal) / step));
  if (op === '<=' && step > 0) return Math.max(0, Math.floor((limitNum - initVal) / step) + 1);
  if (op === '>' && step < 0) return Math.max(0, Math.ceil((initVal - limitNum) / (-step)));
  if (op === '>=' && step < 0) return Math.max(0, Math.floor((initVal - limitNum) / (-step)) + 1);
  return null;
}

function resolveNumericForBound(rawLoop) {
  const st = rawLoop.stream;
  const nf = rawLoop.numericFor;
  const { tokens } = st;
  const [is, ie] = nf.init;
  const [cs, ce] = nf.cond;
  const [us, ue] = nf.update;
  if (is > ie || cs > ce) return null;

  let eqIdx = -1;
  for (let i = is; i <= ie; i++) {
    if (tokens[i].value === '=' && st.depths[i] === st.depths[is]) {
      eqIdx = i;
      break;
    }
  }
  if (eqIdx === -1 || eqIdx === is) return null;
  const initVar = tokens[eqIdx - 1].value;
  if (eqIdx + 1 > ie || tokens[eqIdx + 1].type !== 'num') return null;
  const initVal = Number(tokens[eqIdx + 1].value);

  let opIdx = -1;
  for (let i = cs; i <= ce; i++) {
    if (tokens[i].value === '<' || tokens[i].value === '<=' || tokens[i].value === '>' || tokens[i].value === '>=') {
      if (st.depths[i] === st.depths[cs]) {
        opIdx = i;
        break;
      }
    }
  }
  if (opIdx === -1 || opIdx - 1 < cs || tokens[opIdx - 1].value !== initVar) return null;
  const op = tokens[opIdx].value;
  const limitStart = opIdx + 1;
  const limitEnd = ce;
  if (limitStart > limitEnd) return null;

  let step = op === '<' || op === '<=' ? 1 : -1;
  for (let i = us; i <= ue; i++) {
    if (tokens[i].value === '++') step = 1;
    else if (tokens[i].value === '--') step = -1;
    else if ((tokens[i].value === '+=' || tokens[i].value === '-=') && i + 1 <= ue && tokens[i + 1].type === 'num') {
      const n = Number(tokens[i + 1].value);
      step = tokens[i].value === '+=' ? n : -n;
    }
  }

  const evidenceBase = {
    file: rawLoop.fileInfo.file,
    line: rawLoop.line,
    headerLine: rawLoop.line,
    loopHeader: nf.headerText,
  };

  if (limitStart === limitEnd && tokens[limitStart].type === 'num') {
    const limitNum = Number(tokens[limitStart].value);
    const count = computeNumericCount(initVal, limitNum, op, step);
    return {
      value: count,
      upperBound: count,
      kind: 'numeric-for-bound',
      evidence: [{
        kind: 'numeric-for-bound',
        value: count,
        file: rawLoop.fileInfo.file,
        line: rawLoop.line,
        sourceText: rawLoop.sourceText || nf.headerText,
        detail: `for 循环 ${initVar}=${initVal}，条件 ${initVar} ${op} ${limitNum}，步长 ${step} -> 迭代 ${count} 次`,
      }],
      detail: `数值 for 上界静态可证：${initVar} ${op} ${limitNum} -> ${count} 次`,
      ...evidenceBase,
    };
  }

  if (limitEnd - 2 >= limitStart && tokens[limitEnd].value === 'length' && (tokens[limitEnd - 1].value === '.' || tokens[limitEnd - 1].value === '?.')) {
    const arr = resolveArrayRef(st, limitStart, limitEnd - 2, rawLoop.fullStart, rawLoop.project);
    if (arr && arr.exactLength != null) {
      const count = computeNumericCount(initVal, arr.exactLength, op, step);
      return {
        value: count,
        upperBound: count,
        kind: 'const-array-length',
        evidence: [{
          kind: 'const-array-length',
          value: count,
          file: arr.evidenceFile,
          line: arr.evidenceLine,
          sourceText: arr.detail,
          detail: `数组 length=${arr.exactLength}（证据行 ${arr.evidenceLine}），for 循环迭代 ${count} 次`,
        }],
        detail: `循环条件长度来自常量数组（length=${arr.exactLength}）`,
      };
    }
  }

  return {
    value: null,
    upperBound: null,
    kind: null,
    evidence: [{
      kind: 'dynamic-for-bound',
      value: null,
      file: rawLoop.fileInfo.file,
      line: rawLoop.line,
      sourceText: nf.headerText,
      detail: 'for 循环条件上界不是可静态解析的字面量或常量数组长度',
    }],
    detail: 'for 循环上界运行时确定，loopBoundEstimate 取 null',
  };
}

function resolveLoopBound(rawLoop, project) {
  rawLoop.project = project;
  if (rawLoop.numericFor) {
    const b = resolveNumericForBound(rawLoop);
    if (b) return b;
  }
  if (rawLoop.kind === 'while') {
    return {
      value: null,
      upperBound: null,
      kind: null,
      evidence: [{
        kind: 'while-loop',
        value: null,
        file: rawLoop.fileInfo.file,
        line: rawLoop.line,
        sourceText: rawLoop.sourceText,
        detail: 'while 循环次数静态不可证',
      }],
      detail: 'while 循环次数不可静态确定',
    };
  }

  const st = rawLoop.sourceStream || rawLoop.stream;
  const s = rawLoop.sourceStartIdx;
  const e = rawLoop.sourceEndIdx;
  const sourceText = rawLoop.sourceText;

  if (rawLoop.kind === 'for-in' && s <= e) {
    if (st.tokens[s].value === '{' && st.bracketMap.get(s) === e) {
      const n = parseObjectKeyCount(st, s);
      if (n != null) {
        return {
          value: n,
          upperBound: n,
          kind: 'object-literal-keys',
          evidence: [{
            kind: 'object-literal-keys',
            value: n,
            file: rawLoop.fileInfo.file,
            line: st.tokens[s].line,
            sourceText,
            detail: `for-in 遍历对象字面量 ${n} 个键`,
          }],
          detail: `对象字面量键数=${n}`,
        };
      }
    }
  }

  const arr = s <= e ? resolveArrayRef(st, s, e, rawLoop.fullStart, project) : null;
  if (arr) {
    const line = s <= e && st.tokens[s] ? st.tokens[s].line : rawLoop.line;
    const evidence = [{
      kind: arr.kind || 'array-loop',
      value: arr.exactLength,
      upperBound: arr.upperBound,
      file: arr.evidenceFile || rawLoop.fileInfo.file,
      line: arr.evidenceLine || line,
      loopHeaderLine: rawLoop.line,
      sourceText,
      detail: `${arr.detail}${arr.kind === 'filtered-array' ? '' : `（loop 位于第 ${rawLoop.line} 行）`}`,
    }];
    const bound = {
      value: arr.exactLength,
      upperBound: arr.upperBound,
      kind: arr.kind,
      evidence,
      detail: arr.detail,
    };
    Object.defineProperty(bound, 'elements', { value: arr.elements || [], enumerable: false });
    return bound;
  }

  const line = s <= e && st.tokens[s] ? st.tokens[s].line : rawLoop.line;
  return {
    value: null,
    upperBound: null,
    kind: null,
    evidence: [{
      kind: 'dynamic-loop-source',
      value: null,
      file: rawLoop.fileInfo.file,
      line,
      loopHeaderLine: rawLoop.line,
      sourceText,
      detail: `循环源 ${sourceText || '(未知)'} 不是模块内/导入的可静态求长字面量数组`,
    }],
    detail: `循环源 ${sourceText || '(未知)'} 长度不可静态确定`,
  };
}

function hasArrayMutation(fi, name) {
  if (!fi._arrayMutationCache) fi._arrayMutationCache = new Map();
  if (fi._arrayMutationCache.has(name)) return fi._arrayMutationCache.get(name);
  const tokens = fi.rootStream.tokens;
  let found = false;
  for (let i = 0; i + 3 < tokens.length; i++) {
    if (tokens[i].type === 'ident' && tokens[i].value === name
      && tokens[i + 1].value === '.'
      && (tokens[i + 2].value === 'push' || tokens[i + 2].value === 'unshift' || tokens[i + 2].value === 'splice'
        || tokens[i + 2].value === 'pop' || tokens[i + 2].value === 'shift')
      && tokens[i + 3].value === '(') {
      found = true;
      break;
    }
  }
  fi._arrayMutationCache.set(name, found);
  return found;
}

function computeExpandPlusSpan(stream, p) {
  const { tokens, depths } = stream;
  const d = depths[p];
  let s = p;
  for (let j = p - 1; j >= 0; j--) {
    if (depths[j] < d) break;
    if (depths[j] === d) {
      const v = tokens[j].value;
      if (CHAIN_BREAKERS.has(v)) break;
      s = j;
    } else {
      s = j;
    }
  }
  let e = p;
  for (let j = p + 1; j < tokens.length; j++) {
    if (depths[j] < d) break;
    if (depths[j] === d) {
      const v = tokens[j].value;
      if (RIGHT_CHAIN_BREAKERS.has(v)) break;
      e = j;
    } else {
      e = j;
    }
  }
  return [s, e];
}

function templateStaticText(tok) {
  return tok.quasis.map((q) => q.text).join('');
}

function classifyAttrContext(attrName) {
  const n = attrName.toLowerCase();
  if (n === 'class') return 'attr-class';
  if (n === 'style') return 'attr-style';
  if (n === 'src' || n === 'href') return 'attr-src';
  return 'attr-other';
}

function classifySkeletonPosition(prefixBeforePlaceholder) {
  const lastCommentOpen = prefixBeforePlaceholder.lastIndexOf('<!--');
  const lastCommentClose = prefixBeforePlaceholder.lastIndexOf('-->');
  if (lastCommentOpen > lastCommentClose) return 'comment';

  const lastLt = prefixBeforePlaceholder.lastIndexOf('<');
  const lastGt = prefixBeforePlaceholder.lastIndexOf('>');
  if (lastLt <= lastGt) return 'text';

  const tagPart = prefixBeforePlaceholder.slice(lastLt + 1);
  let openQuote = null;
  let quotePos = -1;
  for (let i = 0; i < tagPart.length; i++) {
    const ch = tagPart[i];
    if (openQuote) {
      if (ch === openQuote) openQuote = null;
    } else if (ch === '"' || ch === "'") {
      openQuote = ch;
      quotePos = i;
    }
  }
  if (openQuote) {
    const beforeQuote = tagPart.slice(0, quotePos);
    const m = beforeQuote.match(/([a-zA-Z_:][\w:.-]*)\s*=\s*$/);
    return m ? classifyAttrContext(m[1]) : 'attr-other';
  }
  const unquotedEq = tagPart.match(/([a-zA-Z_:][\w:.-]*)\s*=\s*$/);
  if (unquotedEq) return classifyAttrContext(unquotedEq[1]);
  return 'attr-other';
}

export function scanProject(fileEntries, options = {}) {
  const fileMap = new Map();
  const seenFiles = new Set();
  for (const e of fileEntries) {
    if (!e || typeof e.file !== 'string' || !e.file) throw new TypeError('scanProject entries require a non-empty string file');
    if (typeof e.source !== 'string') throw new TypeError(`scanProject entry ${JSON.stringify(e.file)} requires string source`);
    if (seenFiles.has(e.file)) throw new Error(`Duplicate file entry in scanProject: ${e.file}`);
    seenFiles.add(e.file);
    fileMap.set(e.file, null);
  }

  const fileInfos = fileEntries.map((e) => createFileInfo(e));
  for (const fi of fileInfos) fileMap.set(fi.file, fi);

  const memberVarIndex = new Map();
  for (const fi of fileInfos) {
    for (const a of fi.memberAssignments) {
      if (!memberVarIndex.has(a.key)) memberVarIndex.set(a.key, []);
      memberVarIndex.get(a.key).push(a);
    }
  }

  const functionsByKey = new Map();
  for (const fi of fileInfos) {
    for (const fn of fi.functions) {
      if (!fn.calleeKey) continue;
      if (!functionsByKey.has(fn.calleeKey)) functionsByKey.set(fn.calleeKey, []);
      functionsByKey.get(fn.calleeKey).push(fn);
    }
  }

  const project = {
    files: fileInfos,
    fileMap,
    memberVarIndex,
    functionsByKey,
    isImportAssignment(a, fromFileInfo) {
      return a.fileInfo !== fromFileInfo;
    },
  };

  for (const fi of fileInfos) {
    for (const raw of fi.rawLoops) {
      raw.bound = resolveLoopBound(raw, project);
    }
    fi.loops = fi.rawLoops;
  }

  const byFileFragments = new Map();

  const consumedTemplateStarts = new Set();
  const consumedStringStarts = new Set();
  const candidates = [];

  const makeExprItem = (exprText, exprCharStart, exprCharEnd, exprStream, skeletonPrefix) => ({
    expr: exprText,
    exprCharStart,
    exprCharEnd,
    exprStream,
    skeletonPrefix,
  });

  for (const fi of fileInfos) {
    const chainSpans = new Map();
    for (const st of fi.streams) {
      for (let i = 0; i < st.tokens.length; i++) {
        if (st.tokens[i].type === 'punct' && st.tokens[i].value === '+') {
          const [s, e] = computeExpandPlusSpan(st, i);
          if (s <= e) chainSpans.set(`${st.start}:${st.end}:${s}:${e}`, { st, s, e });
        }
      }
    }

    for (const { st, s, e } of chainSpans.values()) {
      const d = st.depths[s];
      const plusIdx = [];
      for (let k = s; k <= e; k++) {
        if (st.tokens[k].value === '+' && st.depths[k] === d) plusIdx.push(k);
      }
      const bounds = [];
      let prev = s;
      for (const p of plusIdx) {
        bounds.push([prev, p - 1]);
        prev = p + 1;
      }
      bounds.push([prev, e]);

      let skeleton = '';
      const exprMeta = [];
      const operandTokenIndices = [];
      const directStringStarts = [];
      const directTemplateStarts = [];
      for (const [a, b] of bounds) {
        if (a > b) continue;
        operandTokenIndices.push([a, b]);
        const single = st.tokens[a];
        if (a === b && single.type === 'string') {
          skeleton += single.cooked;
          directStringStarts.push(single.start);
        } else if (a === b && single.type === 'template') {
          directTemplateStarts.push(single.start);
          skeleton += single.quasis[0].text;
          for (let j = 0; j < single.exprSpans.length; j++) {
            const span = single.exprSpans[j];
            const exprStream = makeStream(st.src, span.start, span.end, st.lineOffset, st.firstLineColumnOffset, st.lineStarts);
            exprStream.fileInfo = fi;
            const exprText = span.text;
            exprMeta.push(makeExprItem(exprText, span.start, span.end, exprStream, skeleton));
            skeleton += placeholderFor(exprMeta.length - 1);
            skeleton += single.quasis[j + 1].text;
          }
        } else {
          const exprText = st.src.slice(st.tokens[a].start, st.tokens[b].end).trim();
          const exprStream = makeStream(st.src, st.tokens[a].start, st.tokens[b].end, st.lineOffset, st.firstLineColumnOffset, st.lineStarts);
          exprStream.fileInfo = fi;
          exprMeta.push(makeExprItem(exprText, st.tokens[a].start, st.tokens[b].end, exprStream, skeleton));
          skeleton += placeholderFor(exprMeta.length - 1);
        }
      }
      if (!containsHtmlTag(skeleton)) continue;

      const startOffset = st.tokens[s].start;
      const endOffset = st.tokens[e].end;
      const pos = posAt(fi, startOffset);
      const endPos = posAt(fi, Math.max(startOffset, endOffset - 1));
      const frag = buildFragmentBase(fi, {
        fragmentKind: 'concat',
        startOffset,
        endOffset,
        startLine: pos.line,
        startColumn: pos.column,
        endLine: endPos.line,
        endColumn: endPos.column,
        rawSkeletonText: skeleton,
        exprMeta,
        tokenSpan: [s, e],
        sourceStream: st,
      });
      frag._directStringStarts = directStringStarts;
      frag._directTemplateStarts = directTemplateStarts;
      candidates.push(frag);
      for (const tStart of directStringStarts) consumedStringStarts.add(tStart);
      for (const tStart of directTemplateStarts) consumedTemplateStarts.add(tStart);
    }

    for (const st of fi.streams) {
      for (const tok of st.tokens) {
        if (tok.type === 'template' && !consumedTemplateStarts.has(tok.start)) {
          let skeleton = tok.quasis[0] ? tok.quasis[0].text : '';
          const exprMeta = [];
          for (let j = 0; j < tok.exprSpans.length; j++) {
            const span = tok.exprSpans[j];
            const exprStream = makeStream(st.src, span.start, span.end, st.lineOffset, st.firstLineColumnOffset, st.lineStarts);
            exprStream.fileInfo = fi;
            exprMeta.push(makeExprItem(span.text, span.start, span.end, exprStream, skeleton));
            skeleton += placeholderFor(exprMeta.length - 1);
            skeleton += tok.quasis[j + 1].text;
          }
          if (!containsHtmlTag(skeleton)) continue;
          const pos = posAt(fi, tok.start);
          const endPos = posAt(fi, Math.max(tok.start, tok.end - 1));
          candidates.push(buildFragmentBase(fi, {
            fragmentKind: 'template',
            startOffset: tok.start,
            endOffset: tok.end,
            startLine: pos.line,
            startColumn: pos.column,
            endLine: endPos.line,
            endColumn: endPos.column,
            rawSkeletonText: skeleton,
            exprMeta,
            sourceStream: st,
          }));
        } else if (tok.type === 'string' && !consumedStringStarts.has(tok.start)) {
          if (!containsHtmlTag(tok.cooked)) continue;
          const pos = posAt(fi, tok.start);
          const endPos = posAt(fi, Math.max(tok.start, tok.end - 1));
          candidates.push(buildFragmentBase(fi, {
            fragmentKind: 'string',
            startOffset: tok.start,
            endOffset: tok.end,
            startLine: pos.line,
            startColumn: pos.column,
            endLine: endPos.line,
            endColumn: endPos.column,
            rawSkeletonText: tok.cooked,
            exprMeta: [],
            sourceStream: st,
          }));
        }
      }
    }
  }

  candidates.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.startOffset - b.startOffset));

  const idSet = new Set();
  for (const frag of candidates) {
    if (idSet.has(frag.templateSourceId)) {
      throw new Error(`Duplicate templateSourceId generated: ${frag.templateSourceId}`);
    }
    idSet.add(frag.templateSourceId);
  }

  for (const frag of candidates) {
    let bestParent = null;
    for (const other of candidates) {
      if (other === frag || other.file !== frag.file) continue;
      if (other.startOffset === frag.startOffset) continue;
      for (const em of other.exprMeta) {
        if (em.exprCharStart <= frag.startOffset && frag.endOffset <= em.exprCharEnd) {
          if (!bestParent || (em.exprCharEnd - em.exprCharStart) < (bestParent._spanWidth)) {
            bestParent = other;
            bestParent._spanWidth = em.exprCharEnd - em.exprCharStart;
          }
          break;
        }
      }
    }
    if (bestParent) {
      frag.parentTemplateSourceId = bestParent.templateSourceId;
      bestParent.childTemplateSourceIds.push(frag.templateSourceId);
      bestParent._spanWidth = undefined;
    }
  }
  for (const frag of candidates) delete frag._spanWidth;

  for (const frag of candidates) {
    if (!byFileFragments.has(frag.file)) byFileFragments.set(frag.file, []);
    byFileFragments.get(frag.file).push(frag);
  }

  const fragmentsByStart = new Map();
  for (const frag of candidates) fragmentsByStart.set(`${frag.file}:${frag.startOffset}`, frag);

  const collectFragmentsForRange = (stream, sIdx, eIdx, state) => {
    const out = new Set();
    if (!stream || sIdx > eIdx || eIdx < 0 || sIdx >= stream.tokens.length) return out;
    const eClamped = Math.min(eIdx, stream.tokens.length - 1);
    const rangeStart = stream.tokens[sIdx].start;
    const rangeEnd = stream.tokens[eClamped].end;
    const fi = stream.fileInfo;
    const fileFrags = byFileFragments.get(fi.file) || [];
    for (const f of fileFrags) {
      if (f.startOffset >= rangeStart && f.endOffset <= rangeEnd) out.add(f.templateSourceId);
    }

    for (let i = sIdx; i <= eClamped; i++) {
      const t = stream.tokens[i];
      if (t.type === 'template') {
        for (const span of t.exprSpans) {
          const est = makeStream(stream.src, span.start, span.end, stream.lineOffset, stream.firstLineColumnOffset, stream.lineStarts);
          est.fileInfo = fi;
          const sub = collectFragmentsForRange(est, 0, est.tokens.length - 1, state);
          for (const id of sub) out.add(id);
        }
        continue;
      }
      if (t.type !== 'ident' || JS_KEYWORDS_NON_VAR.has(t.value)) continue;
      if (stream.tokens[i - 1] && (stream.tokens[i - 1].value === '.' || stream.tokens[i - 1].value === '?.')) continue;

      let cur = i;
      while (cur + 2 <= eClamped && (stream.tokens[cur + 1].value === '.' || stream.tokens[cur + 1].value === '?.') && stream.tokens[cur + 2].type === 'ident') {
        cur += 2;
      }
      const key = dottedKeyFromTokens(stream.tokens, i, cur);

      if (stream.tokens[cur + 1] && stream.tokens[cur + 1].value === '(') {
        const fnDefs = findFunctionDefs(key, fi, project);
        for (const fn of fnDefs) {
          const vk = `fn:${fn.uid}`;
          if (state.visitedFns.has(vk)) continue;
          const nextState = { visitedFns: new Set(state.visitedFns).add(vk), visitedVars: state.visitedVars, depth: state.depth + 1 };
          if (nextState.depth > 12) continue;
          for (const ret of fn.returnSpans) {
            const sub = collectFragmentsForRange(fn.stream, ret.tokenStart, ret.tokenEnd, nextState);
            for (const id of sub) out.add(id);
          }
        }
      } else {
        const vList = [];
        if (key.includes('.')) {
          const memberList = resolveMemberAssignments(key, fi, project);
          for (const a of memberList) vList.push(a);
        } else {
          const vset = new Set();
          resolveVarAssignmentsByName(key, t.start, fi, project, vset, vList, 0);
        }
        for (const a of vList) {
          const vk = `var:${a.fileInfo.file}:${a.posOffset}:${a.rhsTokenStart}:${a.op}`;
          if (state.visitedVars.has(vk)) continue;
          if (state.depth > 12) continue;
          const nextState = { visitedFns: state.visitedFns, visitedVars: new Set(state.visitedVars).add(vk), depth: state.depth + 1 };
          const sub = collectFragmentsForRange(a.stream, a.rhsTokenStart, a.rhsTokenEnd, nextState);
          for (const id of sub) out.add(id);
        }
      }
    }
    return out;
  };

  for (const frag of candidates) {
    const exprs = [];
    for (const em of frag.exprMeta) {
      const posKind = classifySkeletonPosition(em.skeletonPrefix);
      let context;
      if (posKind === 'attr-class' || posKind === 'attr-style' || posKind === 'attr-src' || posKind === 'attr-other') {
        context = posKind;
      } else {
        const st = em.exprStream;
        const ids = st.tokens.length ? collectFragmentsForRange(st, 0, st.tokens.length - 1, { visitedFns: new Set(), visitedVars: new Set(), depth: 0 }) : new Set();
        context = ids.size > 0 ? 'fragment' : 'text';
      }
      exprs.push({ index: exprs.length, expr: em.expr, context });
    }
    frag.exprs = exprs;
  }

  const innerHtmlSites = [];
  const siteKeySet = new Set();
  for (const fi of fileInfos) {
    for (const st of fi.streams) {
      const { tokens } = st;
      for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].type !== 'ident' || tokens[i].value !== 'innerHTML') continue;
        if (!tokens[i - 1] || tokens[i - 1].value !== '.') continue;
        const nextOp = tokens[i + 1];
        if (!nextOp || (nextOp.value !== '=' && nextOp.value !== '+=')) continue;
        const siteKey = `${fi.file}:${tokens[i].start}`;
        if (siteKeySet.has(siteKey)) continue;
        siteKeySet.add(siteKey);

        const rs = i + 2;
        const re = rs < tokens.length ? readExprEnd(st, rs, { stopAtComma: false }) : rs - 1;
        const targetObject = i - 2 >= 0 ? tokens[i - 2].value : '';
        const targetExpr = `${targetObject}.innerHTML`;

        const isEmptyClear = (re === rs && tokens[rs].type === 'string' && tokens[rs].cooked.trim() === '')
          || (re === rs && tokens[rs].type === 'template' && tokens[rs].exprSpans.length === 0 && tokens[rs].quasis[0].text.trim() === '');

        const rhsIds = (rs <= re)
          ? collectFragmentsForRange(st, rs, re, { visitedFns: new Set(), visitedVars: new Set(), depth: 0 })
          : new Set();
        const rhsRangeStart = rs <= re ? tokens[rs].start : tokens[i].end;
        const rhsRangeEnd = rs <= re ? tokens[re].end : tokens[i].end;
        const directIds = new Set();
        for (const f of byFileFragments.get(fi.file) || []) {
          if (f.startOffset >= rhsRangeStart && f.endOffset <= rhsRangeEnd) directIds.add(f.templateSourceId);
        }
        const sortedIds = Array.from(rhsIds).sort(compareFragmentIdsByPosition(candidates));

        const via = new Set();
        if (directIds.size > 0) via.add('direct-literal');
        if (rhsIds.size > directIds.size || (rhsIds.size > 0 && directIds.size === 0)) {
          const rhsTokenSlice = rs <= re ? tokens.slice(rs, re + 1) : [];
          const hasCall = rhsTokenSlice.some((t, k) => t.value === '(' && k > 0 && rhsTokenSlice[k - 1].type === 'ident');
          if (hasCall) via.add('function-return');
          via.add('intermediate-var');
        }

        const pos = posAt(fi, tokens[i].start);
        innerHtmlSites.push({
          file: fi.file,
          line: pos.line,
          column: pos.column,
          offset: tokens[i].start,
          operator: nextOp.value,
          targetExpr,
          targetObject,
          isEmptyClear,
          linkedTemplateIds: sortedIds,
          status: isEmptyClear ? 'empty-clear' : (sortedIds.length > 0 ? 'extracted' : 'non-literal'),
          resolvedVia: Array.from(via).sort(),
          rhsText: rs <= re ? fi.source.slice(tokens[rs].start, tokens[re].end).replace(/\s+/g, ' ').trim().slice(0, 140) : '',
          _rhsTokens: rs <= re ? tokens.slice(rs, re + 1) : [],
        });
      }
    }
  }

  const fragById = new Map(candidates.map((f) => [f.templateSourceId, f]));
  for (const site of innerHtmlSites) {
    const siteRef = `${site.file}:${site.line}:${site.column}`;
    for (const id of site.linkedTemplateIds) {
      const frag = fragById.get(id);
      if (frag && !frag.innerHtmlSiteKeys.includes(siteRef)) frag.innerHtmlSiteKeys.push(siteRef);
    }
  }

  const htmlHelpers = [];
  for (const fi of fileInfos) {
    for (const fn of fi.functions) {
      if (!fn.calleeKey || !fn.paramNames.length) continue;
      for (let pi = 0; pi < fn.paramNames.length; pi++) {
        const pName = fn.paramNames[pi];
        const forwarding = innerHtmlSites.find((s) => {
          if (s.file !== fi.file) return false;
          const fnScopeId = scopeAtOffset(fi.scopes, s.offset).id;
          const inFn = fnScopeId === fn.scopeId || isScopeInside(fi.scopes, fnScopeId, fn.scopeId);
          return inFn && s._rhsTokens.length === 1 && s._rhsTokens[0].type === 'ident' && s._rhsTokens[0].value === pName;
        });
        if (forwarding) {
          htmlHelpers.push({
            key: fn.calleeKey,
            paramIndex: pi,
            paramName: pName,
            file: fi.file,
            line: fn.stream.tokens[fn.tokenStart].line,
            sinkLocation: `${forwarding.file}:${forwarding.line}:${forwarding.column}`,
          });
        }
      }
    }
  }

  const helperHtmlCallSites = [];
  const helperKeysSeen = new Set(htmlHelpers.map((h) => h.key));
  for (const fi of fileInfos) {
    for (const st of fi.streams) {
      const { tokens, bracketMap } = st;
      for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].type !== 'ident') continue;
        let cur = i;
        while (cur + 2 < tokens.length && (tokens[cur + 1].value === '.' || tokens[cur + 1].value === '?.') && tokens[cur + 2].type === 'ident') {
          cur += 2;
        }
        if (tokens[i - 1] && tokens[i - 1].value === '.') continue;
        const key = dottedKeyFromTokens(tokens, i, cur);
        if (!helperKeysSeen.has(key)) continue;
        if (!tokens[cur + 1] || tokens[cur + 1].value !== '(' || !bracketMap.has(cur + 1)) continue;
        const closeParen = bracketMap.get(cur + 1);
        for (const helper of htmlHelpers.filter((h) => h.key === key)) {
          const args = splitTokenRange(st, cur + 2, closeParen - 1, ',', st.depths[cur + 1] + 1);
          if (helper.paramIndex >= args.length) continue;
          const [a, b] = args[helper.paramIndex];
          const rangeStart = tokens[a].start;
          const rangeEnd = tokens[b].end;
          const ids = [];
          for (const frag of byFileFragments.get(fi.file) || []) {
            if (frag.startOffset >= rangeStart && frag.endOffset <= rangeEnd) ids.push(frag.templateSourceId);
          }
          ids.sort(compareFragmentIdsByPosition(candidates));
          const pos = posAt(fi, tokens[i].start);
          const hostContext = computeHelperHostContext(st, args, helper.paramIndex);
          const callRec = {
            helper: key,
            paramIndex: helper.paramIndex,
            file: fi.file,
            line: pos.line,
            column: pos.column,
            linkedTemplateIds: ids,
            containsHtmlTemplate: ids.length > 0,
            sinkLocation: helper.sinkLocation,
            argText: fi.source.slice(rangeStart, rangeEnd).replace(/\s+/g, ' ').trim().slice(0, 140),
            hostContext,
          };
          helperHtmlCallSites.push(callRec);
          for (const id of ids) {
            const frag = fragById.get(id);
            if (frag) {
              frag.helperCalls.push({
                helper: key,
                file: fi.file,
                line: pos.line,
                column: pos.column,
                sinkLocation: helper.sinkLocation,
              });
              if (hostContext) pushUniqueHostContext(frag.hostContexts, hostContext);
            }
          }
        }
      }
    }
  }

  for (const frag of candidates) {
    const fi = fileMap.get(frag.file);
    if (fi) collectCreateElementHostContexts(frag, fi, innerHtmlSites);
    const assignedVars = fi
      ? Array.from(new Set(fi.varAssignments
          .filter((a) => a.kind === 'var' && a.start <= frag.startOffset && frag.endOffset <= a.end)
          .map((a) => a.key))).sort()
      : [];
    frag.assignedVariables = assignedVars;
    frag.isAccumulatorAssignment = Boolean(fi && fi.varAssignments.some(
      (a) => a.op === '+=' && a.kind === 'var' && a.start <= frag.startOffset && frag.endOffset <= a.end,
    ));
    const sinks = new Set();
    if (frag.innerHtmlSiteKeys.length > 0) sinks.add('innerHTML');
    if (frag.helperCalls.length > 0) sinks.add('html-helper');
    if (frag.isAccumulatorAssignment || assignedVars.length > 0) sinks.add('intermediate-var');
    frag.sinkKinds = Array.from(sinks).sort();
    if (frag.sinkKinds.length === 0) {
      frag.sinkKinds = frag.parentTemplateSourceId ? ['nested-template'] : ['static-html-literal'];
    }
    frag.staticOccurrenceCount = Math.max(1, frag.innerHtmlSiteKeys.length + frag.helperCalls.length);
    frag.innerHtmlSiteCount = frag.innerHtmlSiteKeys.length;
    frag.helperCallSiteCount = frag.helperCalls.length;
    frag.estimatedInstances = frag.loopBoundEstimate !== null && frag.loopBoundEstimate !== undefined
      ? Math.max(1, frag.loopBoundEstimate)
      : frag.staticOccurrenceCount;
    frag.instanceEstimateBasis = frag.loopBoundEstimate !== null && frag.loopBoundEstimate !== undefined
      ? `loopBoundEstimate=${frag.loopBoundEstimate}（静态循环长度，实例估算下限取 max(1, length)）`
      : `staticOccurrenceCount=${frag.staticOccurrenceCount}（循环长度不可静态确定，回退静态出现次数）`;

    delete frag.exprMeta;
    delete frag._directStringStarts;
    delete frag._directTemplateStarts;
    delete frag.sourceStream;
    delete frag.sourceFilePath;
    delete frag._startOffsetInternal;
  }

  for (const site of innerHtmlSites) {
    delete site._fnScopeId;
    delete site._rhsTokens;
    site.linkedTemplateIds.sort();
  }

  innerHtmlSites.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.column - b.column));
  helperHtmlCallSites.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.column - b.column));

  const totalInnerHtml = innerHtmlSites.length;
  const emptyClearCount = innerHtmlSites.filter((s) => s.status === 'empty-clear').length;
  const nonEmptyCount = totalInnerHtml - emptyClearCount;
  const extractedInnerHtmlCount = innerHtmlSites.filter((s) => s.status === 'extracted').length;
  const nonLiteralInnerHtmlCount = innerHtmlSites.filter((s) => s.status === 'non-literal').length;

  return {
    files: fileInfos.map((fi) => ({
      file: fi.file,
      lineCount: fi.lineStarts.length,
      createElementCount: fi.createElementCount,
      createElementNSCount: fi.createElementNSCount,
      innerHtmlSiteCount: innerHtmlSites.filter((s) => s.file === fi.file).length,
      fragmentCount: candidates.filter((f) => f.file === fi.file).length,
    })),
    fragments: candidates,
    loops: fileInfos.flatMap((fi) => fi.loops.map((l) => ({
      file: fi.file,
      kind: l.kind,
      line: l.line,
      bodyStart: l.bodyStart,
      bodyEnd: l.bodyEnd,
      sourceText: l.sourceText,
      loopVarNames: l.loopVarNames,
      bound: l.bound ? { value: l.bound.value, kind: l.bound.kind, upperBound: l.bound.upperBound, evidence: l.bound.evidence } : null,
    }))),
    innerHtmlSites,
    helperHtmlCallSites: helperHtmlCallSites.filter((c) => c.containsHtmlTemplate),
    allHelperCallsCount: helperHtmlCallSites.length,
    htmlHelpers,
    totals: {
      innerHtmlAssignmentCount: totalInnerHtml,
      innerHtmlEmptyClearCount: emptyClearCount,
      innerHtmlNonEmptyCount: nonEmptyCount,
      innerHtmlExtractedCount: extractedInnerHtmlCount,
      innerHtmlNonLiteralCount: nonLiteralInnerHtmlCount,
      htmlFragmentCount: candidates.length,
      childTemplateCount: candidates.filter((f) => f.isChildTemplate).length,
      innerHtmlLinkedFragmentCount: candidates.filter((f) => f.innerHtmlSiteCount > 0).length,
      helperHtmlCallSiteCount: helperHtmlCallSites.filter((c) => c.containsHtmlTemplate).length,
      helperAllCallCount: helperHtmlCallSites.length,
      createElementCount: fileInfos.reduce((sum, fi) => sum + fi.createElementCount, 0),
      createElementNSCount: fileInfos.reduce((sum, fi) => sum + fi.createElementNSCount, 0),
    },
  };
}

function isScopeInside(scopes, innerId, outerId) {
  let cur = scopes.find((s) => s.id === innerId);
  while (cur) {
    if (cur.id === outerId) return true;
    if (cur.parentId < 0 || cur.id === cur.parentId) break;
    cur = scopes.find((s) => s.id === cur.parentId);
  }
  return false;
}

function findFunctionDefs(key, fi, project) {
  const local = fi.functionsByKey.get(key);
  if (local && local.length) return local;
  const globalList = project.functionsByKey.get(key);
  if (!globalList || !globalList.length) {
    if (!key.includes('.')) return [];
    const lastName = key.split('.').pop();
    return project.functionsByKey.get(lastName) || [];
  }
  if (globalList.length === 1) return globalList;
  return globalList.filter((fn) => fn.fileInfo === fi).length ? globalList.filter((fn) => fn.fileInfo === fi) : globalList;
}

function compareFragmentIdsByPosition(allFragments) {
  const order = new Map(allFragments.map((f) => [f.templateSourceId, f]));
  return (a, b) => {
    const fa = order.get(a);
    const fb = order.get(b);
    if (!fa || !fb) return a < b ? -1 : a > b ? 1 : 0;
    return fa.file < fb.file ? -1 : fa.file > fb.file ? 1 : fa.startOffset - fb.startOffset;
  };
}

function posAt(fi, offset) {
  const p = lineColAt(fi.lineStarts, offset);
  return {
    line: p.line + fi.lineOffset,
    column: p.column + (p.line === 1 ? fi.firstLineColumnOffset : 0),
  };
}

function buildFragmentBase(fi, data) {
  const enclosing = fi.loops
    .filter((l) => l.bodyStart <= data.startOffset && data.endOffset <= l.bodyEnd)
    .sort((a, b) => a.bodyStart - b.bodyStart);

  const loopBounds = enclosing.map((l) => l.bound.value);
  const allLoopBoundsKnown = loopBounds.length > 0 && loopBounds.every((v) => v !== null && v !== undefined);
  const loopBoundEstimate = allLoopBoundsKnown ? loopBounds.reduce((acc, v) => acc * v, 1) : null;

  const loopUpperValues = enclosing.map((l) => (l.bound.upperBound !== null && l.bound.upperBound !== undefined ? l.bound.upperBound : l.bound.value));
  const allUpperKnown = loopUpperValues.length > 0 && loopUpperValues.every((v) => v !== null && v !== undefined);
  const upperInstances = allUpperKnown ? loopUpperValues.reduce((acc, v) => acc * v, 1) : null;

  const innermost = enclosing.length ? enclosing[enclosing.length - 1] : null;
  const templateSourceId = `${fi.file}:${data.startLine}:${data.startColumn}`;

  let loopBoundSource;
  if (!enclosing.length) {
    loopBoundSource = '不在静态循环体内（实例数回退静态出现次数）';
  } else if (innermost.bound.evidence && innermost.bound.evidence.length) {
    const ev = innermost.bound.evidence[innermost.bound.evidence.length - 1];
    loopBoundSource = innermost.bound.value !== null
      ? `${innermost.kind} 循环源 ${innermost.sourceText || innermost.bound.detail}，静态长度=${innermost.bound.value}（证据 ${ev.file}:${ev.line}）`
      : `${innermost.kind} 循环源 ${innermost.sourceText || '(未知)'} 长度不可静态确定（${ev.file}:${ev.line}）`;
  } else {
    loopBoundSource = `${innermost.kind} 循环（第 ${innermost.line} 行）`;
  }

  const frag = {
    file: fi.file,
    startLine: data.startLine,
    startColumn: data.startColumn,
    endLine: data.endLine,
    endColumn: data.endColumn,
    templateSourceId,
    fragmentKind: data.fragmentKind,
    rawSkeletonText: data.rawSkeletonText,
    exprs: [],
    exprMeta: data.exprMeta,
    isChildTemplate: enclosing.length > 0,
    loopCount: enclosing.length,
    loopKind: innermost ? innermost.kind : null,
    loopSourceText: innermost ? innermost.sourceText : null,
    loopVarNames: innermost ? innermost.loopVarNames.slice() : [],
    loopVarPattern: innermost ? innermost.varPatternText : null,
    loopBoundEstimate,
    loopBoundEvidence: innermost ? innermost.bound.evidence : null,
    loopBoundSource,
    loopBoundRange: {
      lower: 1,
      upper: enclosing.length === 0 ? 1 : upperInstances,
    },
    enclosingLoopBounds: enclosing.map((l) => ({
      kind: l.kind,
      sourceText: l.sourceText,
      value: l.bound.value,
      upperBound: l.bound.upperBound,
      line: l.line,
      evidence: l.bound.evidence,
    })),
    parentTemplateSourceId: null,
    childTemplateSourceIds: [],
    helperCalls: [],
    hostContexts: [],
    innerHtmlSiteKeys: [],
    innerHtmlSiteCount: 0,
    helperCallSiteCount: 0,
    staticOccurrenceCount: 1,
    estimatedInstances: 1,
    instanceEstimateBasis: '',
    loopBoundMutated: false,
    sinkKinds: [],
    startOffset: data.startOffset,
    endOffset: data.endOffset,
  };
  Object.defineProperty(frag, '_loopArrayElements', {
    value: innermost && innermost.bound && innermost.bound.elements ? innermost.bound.elements : null,
    enumerable: false,
  });
  return frag;
}

function classTokensFromText(text) {
  return String(text || '').split(/\s+/).map((s) => s.trim()).filter((s) => /^[A-Za-z_][\w-]*$/.test(s));
}

function pushUniqueHostContext(list, hc) {
  if (!hc) return;
  const key = JSON.stringify([hc.tag, hc.possibleClasses]);
  if (list.some((x) => JSON.stringify([x.tag, x.possibleClasses]) === key)) return;
  list.push(hc);
  list.sort((a, b) => {
    const ka = JSON.stringify([a.tag, a.possibleClasses]);
    const kb = JSON.stringify([b.tag, b.possibleClasses]);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

function computeHelperHostContext(stream, args, htmlParamIndex) {
  if (htmlParamIndex < 2 || !args[0] || !args[1]) return null;
  const { tokens } = stream;
  const [tA, tB] = args[0];
  let tag = null;
  if (tA === tB && tokens[tA].type === 'string') tag = tokens[tA].cooked.toLowerCase();
  const [cA, cB] = args[1];
  const possible = new Set();
  for (let k = cA; k <= cB; k++) {
    if (tokens[k].type === 'string') {
      for (const cls of classTokensFromText(tokens[k].cooked)) possible.add(cls);
    }
  }
  const possibleClasses = Array.from(possible).sort();
  return { tag: tag || '[dynamic]', staticClasses: possibleClasses.slice(), possibleClasses, source: 'html-helper 参数（tag/cls）' };
}

function completeClassTokensFromQuasi(text, isFirst, isLast) {
  const startsWithSpace = /^\s/.test(text);
  const endsWithSpace = /\s$/.test(text);
  const parts = String(text || '').split(/\s+/);
  if (!isFirst && !startsWithSpace) parts.shift();
  if (!isLast && !endsWithSpace) parts.pop();
  return parts.filter((p) => /^[A-Za-z_][\w-]*$/.test(p));
}

function collectCreateElementHostContexts(frag, fi, innerHtmlSites) {
  const relatedSites = innerHtmlSites.filter((s) => s.file === fi.file && s.linkedTemplateIds.includes(frag.templateSourceId));
  for (const site of relatedSites) {
    if (!site.targetObject || !/^[A-Za-z_$][\w$]*$/.test(site.targetObject)) continue;
    const targetVar = site.targetObject;
    const sc = scopeAtOffset(fi.scopes, site.offset);
    let tag = null;
    for (const a of fi.varAssignments) {
      if (a.kind !== 'var' || a.key !== targetVar) continue;
      if (a.scopeId !== sc.id && !(a.posOffset >= sc.start && a.posOffset <= sc.end)) continue;
      const st = a.stream;
      for (let k = a.rhsTokenStart; k <= a.rhsTokenEnd; k++) {
        if (st.tokens[k].value === 'createElement' && st.tokens[k + 1] && st.tokens[k + 1].value === '('
          && st.tokens[k + 2] && st.tokens[k + 2].type === 'string') {
          tag = st.tokens[k + 2].cooked.toLowerCase();
          break;
        }
      }
      if (tag) break;
    }
    if (!tag) continue;

    const staticSet = new Set();
    const possibleSet = new Set();
    for (const a of fi.varAssignments) {
      if (a.posOffset < sc.start || a.posOffset > sc.end) continue;
      if (a.kind === 'member' && a.key === `${targetVar}.className`) {
        const st = a.stream;
        const rs = a.rhsTokenStart;
        const re = a.rhsTokenEnd;
        if (rs === re && st.tokens[rs].type === 'string') {
          for (const cls of classTokensFromText(st.tokens[rs].cooked)) {
            staticSet.add(cls);
            possibleSet.add(cls);
          }
        } else if (rs === re && st.tokens[rs].type === 'template') {
          const tok = st.tokens[rs];
          tok.quasis.forEach((q, qi) => {
            for (const cls of completeClassTokensFromQuasi(q.text, qi === 0, qi === tok.quasis.length - 1)) {
              staticSet.add(cls);
              possibleSet.add(cls);
            }
            if (qi < tok.quasis.length - 1 && q.text.trim()) {
              const parts = q.text.trim().split(/\s+/);
              const tail = parts[parts.length - 1];
              if (tail && !tail.endsWith('-') && /^[A-Za-z_][\w-]*$/.test(tail)) possibleSet.add(tail);
            }
          });
          for (const span of tok.exprSpans) {
            for (const word of span.text.match(/['"]\s*([A-Za-z_][\w-]+)\s*['"]/g) || []) {
              const m = word.match(/[A-Za-z_][\w-]+/);
              if (m) possibleSet.add(m[0]);
            }
          }
        }
      }
    }
    for (const st of fi.streams) {
      const { tokens } = st;
      for (let k = 0; k + 5 < tokens.length; k++) {
        if (tokens[k].value !== targetVar || tokens[k + 1].value !== '.' || tokens[k + 2].value !== 'classList') continue;
        if (tokens[k + 3].value !== '.') continue;
        if (tokens[k + 4].value !== 'add' && tokens[k + 4].value !== 'toggle') continue;
        if (tokens[k + 5].value !== '(') continue;
        const closeParen = st.bracketMap.get(k + 5);
        const endJ = closeParen !== undefined ? closeParen : tokens.length;
        for (let j = k + 6; j < endJ; j++) {
          if (tokens[j].type === 'string') {
            for (const cls of classTokensFromText(tokens[j].cooked)) possibleSet.add(cls);
          }
        }
      }
    }
    if (!staticSet.size && !possibleSet.size) {
      pushUniqueHostContext(frag.hostContexts, { tag, staticClasses: [], possibleClasses: [], source: 'createElement 宿主（class 未静态确定）' });
    } else {
      pushUniqueHostContext(frag.hostContexts, {
        tag,
        staticClasses: Array.from(staticSet).sort(),
        possibleClasses: Array.from(possibleSet).sort(),
        source: `createElement('${tag}') 宿主 className/classList`,
      });
    }
  }
}

export function extractHtmlFragments(source, options = {}) {
  const res = scanProject([{ file: options.file || 'input.ts', source, lineOffset: options.lineOffset || 0 }], options);
  return res.fragments;
}

export function findInnerHtmlSites(source, options = {}) {
  const res = scanProject([{ file: options.file || 'input.ts', source, lineOffset: options.lineOffset || 0 }], options);
  return res.innerHtmlSites;
}
