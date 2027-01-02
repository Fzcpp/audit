#!/usr/bin/env node
/*
 * ADR-038 F2 lexical try/catch/finally and bare globalThis auditor.
 *
 * Lexical rules (conservative, deterministic, zero dependencies):
 * - maskNonCode blanks comments, string bodies, template raw chunks and regex literals
 *   to spaces while preserving '\n'/'\r' and exact string length; `${...}` expressions
 *   stay code via a stack that handles nested templates and braces.
 * - Regex vs division: '/' starts a regex unless the preceding significant token is an
 *   identifier (excluding keywords return/throw/case/delete/void/typeof/instanceof/in/of/
 *   new/yield/await/else/do), a number, a string/template/regex literal, ')' or ']'.
 * - return in a catch is flagged unless inside a nested `function` or `=>` body.
 * - break/continue are flagged outside nested loops/switch (`for`/`while`/`do`/`switch`)
 *   and nested function bodies; labeled breaks to outer labels are still flagged.
 * - Last top-level catch statement must start with `throw`; a final `if (...) { throw ... }`
 *   block with no `return` inside yields advisory warning REVIEW_THROW_CONTROL_FLOW instead
 *   of hard violation ENDS_WITHOUT_THROW. Warnings never count toward violationCount.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof',
  'in', 'of', 'new', 'yield', 'await', 'else', 'do',
]);

const L0_ALLOW_RE = /^\s*\/\/\s*catch-audit-allow:\s*(L0-[a-z0-9-]+)\s+(\S.{5,160})$/;
const L2_ALLOW_RE = /^\s*\/\/\s*catch-audit-allow:\s*(L2-[a-z0-9-]+)\s+(\S.{5,160})$/;

function findTierAllowMarker(lines, tryLine) {
  for (let ln = tryLine - 1; ln >= tryLine - 3 && ln >= 1; ln -= 1) {
    const lineText = lines[ln - 1] || '';
    if (!lineText.includes('catch-audit-allow')) continue;
    const m0 = L0_ALLOW_RE.exec(lineText);
    if (m0) return { kind: 'L0', slug: m0[1], note: m0[2] };
    const m2 = L2_ALLOW_RE.exec(lineText);
    if (m2) return { kind: 'L2', slug: m2[1], note: m2[2] };
    return null;
  }
  return null;
}

function isIdentStartCode(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentPartCode(c) {
  return isIdentStartCode(c) || (c >= 48 && c <= 57);
}

function isDigitCode(c) {
  return c >= 48 && c <= 57;
}

function isLetterCode(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isSpaceChar(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
    || ch === '\f' || ch === '\v' || ch === '\u00a0' || ch === '\ufeff';
}

function canStartRegex(prevToken) {
  if (prevToken === 'identifier' || prevToken === 'number' || prevToken === 'literal') return false;
  if (prevToken === ')' || prevToken === ']' || prevToken === '}') return false;
  return true;
}

export function maskNonCode(source) {
  const text = String(source ?? '');
  const n = text.length;
  const out = text.split('');
  const maskAt = (idx) => {
    const ch = text[idx];
    if (ch !== '\n' && ch !== '\r') out[idx] = ' ';
  };

  const stack = [{ type: 'code', braceDepth: 0, isTemplateExpr: false }];
  let prevToken = '';
  let i = 0;

  while (i < n) {
    const top = stack[stack.length - 1];

    if (top.type === 'template') {
      const ch = text[i];
      if (ch === '\\') {
        maskAt(i);
        if (i + 1 < n) maskAt(i + 1);
        i += 2;
      } else if (ch === '`') {
        out[i] = ' ';
        stack.pop();
        prevToken = 'literal';
        i += 1;
      } else if (ch === '$' && text[i + 1] === '{') {
        out[i] = '$';
        out[i + 1] = '{';
        stack.push({ type: 'code', braceDepth: 0, isTemplateExpr: true });
        prevToken = '${';
        i += 2;
      } else {
        maskAt(i);
        i += 1;
      }
      continue;
    }

    const ch = text[i];
    const code = text.charCodeAt(i);

    if (isSpaceChar(ch)) {
      i += 1;
      continue;
    }

    if (ch === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n' && text[i] !== '\r') {
        maskAt(i);
        i += 1;
      }
      continue;
    }

    if (ch === '/' && text[i + 1] === '*') {
      maskAt(i);
      maskAt(i + 1);
      i += 2;
      while (i < n) {
        if (text[i] === '*' && text[i + 1] === '/') {
          maskAt(i);
          maskAt(i + 1);
          i += 2;
          break;
        }
        maskAt(i);
        i += 1;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      maskAt(i);
      i += 1;
      while (i < n) {
        const c = text[i];
        if (c === '\\') {
          maskAt(i);
          if (i + 1 < n) maskAt(i + 1);
          i += 2;
          continue;
        }
        if (c === ch) {
          maskAt(i);
          i += 1;
          break;
        }
        if (c === '\n' || c === '\r') break;
        maskAt(i);
        i += 1;
      }
      prevToken = 'literal';
      continue;
    }

    if (ch === '`') {
      out[i] = ' ';
      stack.push({ type: 'template' });
      i += 1;
      continue;
    }

    if (ch === '{') {
      top.braceDepth += 1;
      prevToken = '{';
      i += 1;
      continue;
    }

    if (ch === '}') {
      if (top.isTemplateExpr && top.braceDepth === 0) {
        stack.pop();
        i += 1;
        continue;
      }
      if (top.braceDepth > 0) top.braceDepth -= 1;
      prevToken = '}';
      i += 1;
      continue;
    }

    if (isIdentStartCode(code)) {
      const start = i;
      i += 1;
      while (i < n && isIdentPartCode(text.charCodeAt(i))) i += 1;
      const word = text.slice(start, i);
      prevToken = REGEX_PRECEDING_KEYWORDS.has(word) ? word : 'identifier';
      continue;
    }

    if (isDigitCode(code) || (ch === '.' && isDigitCode(text.charCodeAt(i + 1)))) {
      i += 1;
      while (i < n) {
        const c = text.charCodeAt(i);
        if (isIdentPartCode(c) || text[i] === '.') i += 1;
        else break;
      }
      prevToken = 'number';
      continue;
    }

    if (ch === '/') {
      if (!canStartRegex(prevToken)) {
        prevToken = '/';
        i += 1;
        continue;
      }
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n) {
        const c = text[j];
        if (c === '\n' || c === '\r') break;
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (closed) {
        while (j < n && isLetterCode(text.charCodeAt(j))) j += 1;
        for (let k = i; k < j; k += 1) maskAt(k);
        prevToken = 'literal';
        i = j;
        continue;
      }
      prevToken = '/';
      i += 1;
      continue;
    }

    prevToken = ch;
    i += 1;
  }

  return out.join('');
}

function isWordAt(text, idx, word) {
  if (!text.startsWith(word, idx)) return false;
  const before = idx > 0 ? text.charCodeAt(idx - 1) : -1;
  const afterIdx = idx + word.length;
  const after = afterIdx < text.length ? text.charCodeAt(afterIdx) : -1;
  if (before !== -1 && isIdentPartCode(before)) return false;
  if (after !== -1 && isIdentPartCode(after)) return false;
  return true;
}

function skipWs(text, idx, end) {
  let p = idx;
  while (p < end && isSpaceChar(text[p])) p += 1;
  return p;
}

function findMatchingChar(text, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    const c = text[i];
    if (c === openCh) depth += 1;
    else if (c === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function makeLineIndex(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, column: offset - starts[lo] + 1 };
  };
}

function tokenizeRange(masked, start, end) {
  const tokens = [];
  let i = start;
  while (i < end) {
    const ch = masked[i];
    if (isSpaceChar(ch)) {
      i += 1;
      continue;
    }
    const code = masked.charCodeAt(i);
    if (isIdentStartCode(code)) {
      const s = i;
      i += 1;
      while (i < end && isIdentPartCode(masked.charCodeAt(i))) i += 1;
      tokens.push({ value: masked.slice(s, i), start: s, end: i });
      continue;
    }
    if (isDigitCode(code)) {
      const s = i;
      i += 1;
      while (i < end && (isIdentPartCode(masked.charCodeAt(i)) || masked[i] === '.')) i += 1;
      tokens.push({ value: masked.slice(s, i), start: s, end: i });
      continue;
    }
    if (ch === '=' && masked[i + 1] === '>') {
      tokens.push({ value: '=>', start: i, end: i + 2 });
      i += 2;
      continue;
    }
    tokens.push({ value: ch, start: i, end: i + 1 });
    i += 1;
  }
  return tokens;
}

function buildBracketMatches(tokens) {
  const match = new Int32Array(tokens.length).fill(-1);
  const stack = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const v = tokens[i].value;
    if (v === '(' || v === '[' || v === '{') {
      stack.push(i);
    } else if (v === ')' || v === ']' || v === '}') {
      const open = stack.pop();
      if (open !== undefined) {
        match[open] = i;
        match[i] = open;
      }
    }
  }
  return match;
}

function buildDepthArray(length, intervals) {
  const diff = new Int32Array(length + 1);
  for (const [start, endExclusive] of intervals) {
    if (start >= 0 && endExclusive <= length && start < endExclusive) {
      diff[start] += 1;
      diff[endExclusive] -= 1;
    }
  }
  const depths = new Int32Array(length);
  let cur = 0;
  for (let i = 0; i < length; i += 1) {
    cur += diff[i];
    depths[i] = cur;
  }
  return depths;
}

function findFunctionIntervals(tokens, match) {
  const intervals = [];
  for (let k = 0; k < tokens.length; k += 1) {
    const v = tokens[k].value;
    if (v === 'function') {
      let p = k + 1;
      if (tokens[p]?.value === '*') p += 1;
      if (tokens[p] && tokens[p].value !== '(') p += 1;
      if (tokens[p]?.value === '(' && match[p] > p) {
        const openBrace = match[p] + 1;
        if (tokens[openBrace]?.value === '{' && match[openBrace] > openBrace) {
          intervals.push([openBrace + 1, match[openBrace]]);
        }
      }
    } else if (v === '=>') {
      const openBrace = k + 1;
      if (tokens[openBrace]?.value === '{' && match[openBrace] > openBrace) {
        intervals.push([openBrace + 1, match[openBrace]]);
      }
    }
  }
  return intervals;
}

function findLoopSwitchIntervals(tokens, match) {
  const intervals = [];
  for (let k = 0; k < tokens.length; k += 1) {
    const v = tokens[k].value;
    if (v === 'do' && tokens[k + 1]?.value === '{') {
      const closeBrace = match[k + 1];
      if (closeBrace > k + 1) intervals.push([k + 2, closeBrace]);
      continue;
    }
    if (v !== 'for' && v !== 'while' && v !== 'switch') continue;
    if (v === 'while' && tokens[k - 1]?.value === '}') continue;
    const p = k + 1;
    if (tokens[p]?.value !== '(' || match[p] <= p) continue;
    const bodyStart = match[p] + 1;
    if (tokens[bodyStart]?.value === '{') {
      const closeBrace = match[bodyStart];
      if (closeBrace > bodyStart) intervals.push([bodyStart + 1, closeBrace]);
    } else if (tokens[bodyStart]) {
      let b = 0;
      let br = 0;
      let endExclusive = tokens.length;
      for (let t = bodyStart; t < tokens.length; t += 1) {
        const tv = tokens[t].value;
        if (tv === '(' || tv === '[') b += 1;
        else if (tv === ')' || tv === ']') b -= 1;
        else if (tv === '{') br += 1;
        else if (tv === '}') {
          if (br === 0 && b === 0) {
            endExclusive = t;
            break;
          }
          br -= 1;
        } else if (tv === ';' && b === 0 && br === 0) {
          endExclusive = t + 1;
          break;
        }
      }
      intervals.push([bodyStart, endExclusive]);
    }
  }
  return intervals;
}

function splitTopLevelStatements(tokens) {
  const stmts = [];
  let curStart = -1;
  let b = 0;
  let p = 0;
  let br = 0;
  for (let k = 0; k < tokens.length; k += 1) {
    const v = tokens[k].value;
    if (curStart === -1) {
      if (v === ';') continue;
      curStart = k;
    }
    if (v === '(') p += 1;
    else if (v === ')') p -= 1;
    else if (v === '[') br += 1;
    else if (v === ']') br -= 1;
    else if (v === '{') b += 1;
    else if (v === '}') {
      b -= 1;
      if (b === 0 && p === 0 && br === 0 && curStart !== -1) {
        const next = tokens[k + 1]?.value;
        const continues = next === 'else' || next === 'catch' || next === 'finally'
          || next === ';' || next === ',' || next === ')' || next === ']'
          || (next === 'while' && tokens[curStart].value === 'do');
        if (!continues) {
          stmts.push([curStart, k]);
          curStart = -1;
        }
      }
    } else if (v === ';' && b === 0 && p === 0 && br === 0 && curStart !== -1) {
      stmts.push([curStart, k]);
      curStart = -1;
    }
  }
  if (curStart !== -1) stmts.push([curStart, tokens.length - 1]);
  return stmts;
}

function sortByPosition(a, b) {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  if (a.line !== b.line) return a.line - b.line;
  if (a.column !== b.column) return a.column - b.column;
  const ac = a.code || '';
  const bc = b.code || '';
  return ac < bc ? -1 : ac > bc ? 1 : 0;
}

export function auditSource(source, fileLabel) {
  const text = String(source ?? '');
  const file = typeof fileLabel === 'string' ? fileLabel : '';
  const masked = maskNonCode(text);
  const lineAt = makeLineIndex(text);
  const sourceLines = text.split(/\r?\n/);
  const violations = [];
  const allowedL0 = [];
  const allowedL2 = [];
  const warnings = [];
  const globalThisRefs = [];

  const snippetAt = (start, end) => text.slice(start, Math.min(end, start + 200)).replace(/\s+/g, ' ').trim();

  let gPos = 0;
  while (true) {
    const idx = masked.indexOf('globalThis', gPos);
    if (idx === -1) break;
    gPos = idx + 10;
    if (!isWordAt(masked, idx, 'globalThis')) continue;
    const lc = lineAt(idx);
    globalThisRefs.push({ line: lc.line, column: lc.column });
  }

  let cursor = 0;
  while (cursor < masked.length) {
    const idx = masked.indexOf('try', cursor);
    if (idx === -1) break;
    cursor = idx + 3;
    if (!isWordAt(masked, idx, 'try')) continue;

    const tryOpen = skipWs(masked, idx + 3, masked.length);
    if (masked[tryOpen] !== '{') continue;
    const tryClose = findMatchingChar(masked, tryOpen, '{', '}');
    if (tryClose === -1) continue;

    let p = skipWs(masked, tryClose + 1, masked.length);
    let hasCatch = false;
    let hasFinally = false;
    let catchOpen = -1;
    let catchClose = -1;
    let paramOpen = -1;
    let paramClose = -1;
    let constructEnd = tryClose + 1;
    let catchKeywordStart = idx;

    if (isWordAt(masked, p, 'catch')) {
      hasCatch = true;
      catchKeywordStart = p;
      const afterCatch = skipWs(masked, p + 5, masked.length);
      if (masked[afterCatch] === '(') {
        paramOpen = afterCatch;
        paramClose = findMatchingChar(masked, paramOpen, '(', ')');
        if (paramClose === -1) continue;
        catchOpen = skipWs(masked, paramClose + 1, masked.length);
      } else {
        catchOpen = afterCatch;
      }
      if (masked[catchOpen] !== '{') continue;
      catchClose = findMatchingChar(masked, catchOpen, '{', '}');
      if (catchClose === -1) continue;
      constructEnd = catchClose + 1;
      const afterCatchBlock = skipWs(masked, catchClose + 1, masked.length);
      if (isWordAt(masked, afterCatchBlock, 'finally')) {
        hasFinally = true;
        const finOpen = skipWs(masked, afterCatchBlock + 7, masked.length);
        if (masked[finOpen] === '{') {
          const finClose = findMatchingChar(masked, finOpen, '{', '}');
          if (finClose !== -1) constructEnd = finClose + 1;
        }
      }
    } else if (isWordAt(masked, p, 'finally')) {
      hasFinally = true;
      const finOpen = skipWs(masked, p + 7, masked.length);
      if (masked[finOpen] === '{') {
        const finClose = findMatchingChar(masked, finOpen, '{', '}');
        if (finClose !== -1) constructEnd = finClose + 1;
      }
    }

    if (!hasCatch) {
      continue;
    }

    const tryLc = lineAt(idx);
    const blockId = `${file}:${tryLc.line}:${tryLc.column}`;
    const catchLc = lineAt(catchKeywordStart);
    const snippet = snippetAt(idx, constructEnd);
    const blockViolations = [];
    const addViolation = (code, message, offset = catchKeywordStart) => {
      const lc = offset === catchKeywordStart ? catchLc : lineAt(offset);
      blockViolations.push({ file, line: lc.line, column: lc.column, code, message, snippet, blockId });
    };
    const addWarning = (code, message, offset = catchKeywordStart) => {
      const lc = offset === catchKeywordStart ? catchLc : lineAt(offset);
      warnings.push({ file, line: lc.line, column: lc.column, code, message, snippet });
    };

    const paramText = paramOpen !== -1 && paramClose > paramOpen
      ? masked.slice(paramOpen + 1, paramClose).trim()
      : '';
    if (!paramText) {
      addViolation('BARE_CATCH_NO_BINDING', 'catch lacks a binding parameter (expected catch (err))');
    }

    const bodyTokens = tokenizeRange(masked, catchOpen + 1, catchClose);
    const nonSemiTokens = bodyTokens.filter((t) => t.value !== ';');
    if (nonSemiTokens.length === 0) {
      addViolation('EMPTY_CATCH', 'catch body is empty');
    }

    const match = buildBracketMatches(bodyTokens);
    const fnDepth = buildDepthArray(bodyTokens.length, findFunctionIntervals(bodyTokens, match));
    const loopSwitchDepth = buildDepthArray(bodyTokens.length, findLoopSwitchIntervals(bodyTokens, match));

    let hasThrowOutsideFn = false;
    let hasConsoleLog = false;
    const throwStatements = [];

    for (let k = 0; k < bodyTokens.length; k += 1) {
      const v = bodyTokens[k].value;
      if (fnDepth[k] > 0) continue;
      if (v === 'return') {
        addViolation('CATCH_RETURN', 'catch contains return outside nested function scope', bodyTokens[k].start);
      } else if ((v === 'break' || v === 'continue') && loopSwitchDepth[k] === 0) {
        addViolation('CATCH_CONTINUE_OR_BREAK', `catch contains ${v} outside nested loop/switch`, bodyTokens[k].start);
      } else if (v === 'throw') {
        hasThrowOutsideFn = true;
        let end = k;
        let b = 0;
        let br = 0;
        for (let t = k + 1; t < bodyTokens.length; t += 1) {
          const tv = bodyTokens[t].value;
          if (tv === '(' || tv === '[') b += 1;
          else if (tv === ')' || tv === ']') b -= 1;
          else if (tv === '{') br += 1;
          else if (tv === '}') {
            if (br === 0 && b === 0) break;
            br -= 1;
          } else if (tv === ';' && b === 0 && br === 0) {
            end = t;
            break;
          }
          end = t;
        }
        throwStatements.push([k, end]);
      } else if (v === 'console' && bodyTokens[k + 1]?.value === '.') {
        const method = bodyTokens[k + 2]?.value;
        if (method === 'log' || method === 'warn' || method === 'error' || method === 'info' || method === 'debug') {
          hasConsoleLog = true;
        }
      }
    }

    if (!hasThrowOutsideFn) {
      addViolation('NO_THROW_IN_CATCH', 'catch has no throw outside nested function bodies');
    }

    const stmts = splitTopLevelStatements(bodyTokens);
    if (stmts.length > 0) {
      const last = stmts[stmts.length - 1];
      const firstVal = bodyTokens[last[0]].value;
      if (firstVal !== 'throw') {
        let reviewOnly = false;
        if (firstVal === 'if') {
          const openParen = last[0] + 1;
          const closeParen = tokensParenMatch(bodyTokens, match, openParen);
          const openBrace = closeParen > 0 ? closeParen + 1 : -1;
          const closeBrace = openBrace > 0 && bodyTokens[openBrace]?.value === '{' ? match[openBrace] : -1;
          if (closeBrace === last[1]) {
            let innerThrow = false;
            let innerReturn = false;
            for (let t = openBrace + 1; t < closeBrace; t += 1) {
              if (fnDepth[t] > 0) continue;
              if (bodyTokens[t].value === 'throw') innerThrow = true;
              if (bodyTokens[t].value === 'return') innerReturn = true;
            }
            if (innerThrow && !innerReturn) reviewOnly = true;
          }
        }
        if (reviewOnly) {
          addWarning('REVIEW_THROW_CONTROL_FLOW', 'catch ends with conditional if (...) { throw ... } block; verify all paths rethrow');
        } else {
          addViolation('ENDS_WITHOUT_THROW', 'last top-level catch statement does not start with throw', bodyTokens[last[0]].start);
        }
      }
    }

    for (const [s, e] of throwStatements) {
      const throwStartOffset = bodyTokens[s].start;
      const throwEndOffset = bodyTokens[e].end;
      const maskedThrowText = masked.slice(throwStartOffset, throwEndOffset);
      const afterThrow = bodyTokens[s + 1]?.value;
      const hasCallAfterNew = afterThrow === 'new' && bodyTokens.slice(s + 2, e + 1).some((tok) => tok.value === '(');
      if (afterThrow === 'new' && hasCallAfterNew && !/\bcause\b/.test(maskedThrowText)) {
        addWarning('THROW_WITHOUT_CAUSE_HINT', 'catch throws new error without cause hint and without bare param rethrow', throwStartOffset);
      }
    }

    if (hasConsoleLog && hasThrowOutsideFn) {
      addWarning('CATCH_LOGS_AND_RETHROWS', 'catch logs to console and rethrows', catchKeywordStart);
    }

    const marker = findTierAllowMarker(sourceLines, tryLc.line);
    if (marker && blockViolations.length > 0) {
      const allowedEntry = {
        blockId,
        file,
        line: tryLc.line,
        reason: marker.slug,
        note: marker.note,
        codes: [...new Set(blockViolations.map((v) => v.code))].sort(),
      };
      if (marker.kind === 'L0') allowedL0.push(allowedEntry);
      else if (marker.kind === 'L2') allowedL2.push(allowedEntry);
    } else {
      violations.push(...blockViolations);
    }
  }

  violations.sort(sortByPosition);
  allowedL0.sort((a, b) => (a.blockId < b.blockId ? -1 : a.blockId > b.blockId ? 1 : 0));
  allowedL2.sort((a, b) => (a.blockId < b.blockId ? -1 : a.blockId > b.blockId ? 1 : 0));
  warnings.sort(sortByPosition);
  globalThisRefs.sort((a, b) => a.line - b.line || a.column - b.column);

  const byCode = {};
  for (const v of violations) byCode[v.code] = (byCode[v.code] || 0) + 1;
  const sortedByCode = {};
  for (const key of Object.keys(byCode).sort()) sortedByCode[key] = byCode[key];

  const blockViolationCount = new Set(violations.map((v) => v.blockId)).size;

  return {
    file,
    violationCount: violations.length,
    blockViolationCount,
    warningCount: warnings.length,
    byCode: sortedByCode,
    violations,
    allowedL0,
    allowedL0Count: allowedL0.length,
    allowedL2,
    allowedL2Count: allowedL2.length,
    pass: blockViolationCount === 0,
    warnings,
    globalThisRefs,
  };
}

function tokensParenMatch(tokens, match, idx) {
  if (tokens[idx]?.value !== '(') return -1;
  return match[idx];
}

function collectSourceFiles(dir, out, skipDirs) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (skipDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, out, skipDirs);
    } else if (entry.isFile() && (entry.name.endsWith('.mjs') || entry.name.endsWith('.js'))) {
      out.push(full);
    }
  }
}

export function auditFiles(files, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const rootDir = opts.rootDir ? path.resolve(opts.rootDir) : null;
  const list = Array.isArray(files) ? files : [];

  const violations = [];
  const allowedL0 = [];
  const allowedL2 = [];
  const warnings = [];
  const globalThisRefs = [];
  let filesScanned = 0;

  for (const entry of list) {
    const rawPath = typeof entry === 'string' ? entry : String(entry);
    const absPath = rootDir && !path.isAbsolute(rawPath) ? path.resolve(rootDir, rawPath) : path.resolve(rawPath);
    const fileLabel = rootDir
      ? path.relative(rootDir, absPath).split(path.sep).join('/')
      : rawPath.split(path.sep).join('/');
    const source = fs.readFileSync(absPath, 'utf8');
    filesScanned += 1;
    const res = auditSource(source, fileLabel);
    violations.push(...res.violations);
    allowedL0.push(...res.allowedL0);
    allowedL2.push(...res.allowedL2);
    warnings.push(...res.warnings);
    for (const ref of res.globalThisRefs) {
      globalThisRefs.push({ file: fileLabel, line: ref.line, column: ref.column });
    }
  }

  violations.sort(sortByPosition);
  allowedL0.sort((a, b) => (a.blockId < b.blockId ? -1 : a.blockId > b.blockId ? 1 : 0));
  allowedL2.sort((a, b) => (a.blockId < b.blockId ? -1 : a.blockId > b.blockId ? 1 : 0));
  warnings.sort(sortByPosition);
  globalThisRefs.sort(sortByPosition);

  const byCode = {};
  for (const v of violations) byCode[v.code] = (byCode[v.code] || 0) + 1;
  const sortedByCode = {};
  for (const key of Object.keys(byCode).sort()) sortedByCode[key] = byCode[key];

  const blockMap = new Map();
  for (const v of violations) {
    let entry = blockMap.get(v.blockId);
    if (!entry) {
      entry = { blockId: v.blockId, file: v.file, line: v.line, codes: new Set(), snippet: v.snippet };
      blockMap.set(v.blockId, entry);
    }
    entry.codes.add(v.code);
    if (v.line < entry.line) entry.line = v.line;
  }
  const uniqueBlocks = Array.from(blockMap.values())
    .map((e) => ({
      blockId: e.blockId,
      file: e.file,
      line: e.line,
      codes: Array.from(e.codes).sort(),
      snippet: e.snippet,
    }))
    .sort((a, b) => (a.blockId < b.blockId ? -1 : a.blockId > b.blockId ? 1 : 0));

  return {
    filesScanned,
    violationCount: violations.length,
    blockViolationCount: uniqueBlocks.length,
    uniqueBlocks,
    allowedL0,
    allowedL0Count: allowedL0.length,
    allowedL2,
    allowedL2Count: allowedL2.length,
    pass: uniqueBlocks.length === 0,
    warningCount: warnings.length,
    byCode: sortedByCode,
    violations,
    warnings,
    globalThisRefs,
  };
}

export function mainCli(argv, io) {
  const ioObj = io && typeof io === 'object' ? io : {};
  const defaultCwd = typeof ioObj.cwd === 'string' && ioObj.cwd ? ioObj.cwd : process.cwd();
  const writeOut = typeof ioObj.writeOut === 'function'
    ? (s) => ioObj.writeOut(s)
    : (s) => process.stdout.write(s);

  let rootDir = defaultCwd;
  let scope = 'src';
  let inventory = false;
  let jsonPath = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' && i + 1 < argv.length) {
      rootDir = path.resolve(defaultCwd, argv[++i]);
    } else if (arg === '--scope' && i + 1 < argv.length) {
      scope = argv[++i];
    } else if (arg === '--inventory') {
      inventory = true;
    } else if (arg === '--json' && i + 1 < argv.length) {
      jsonPath = argv[++i];
    }
  }

  const skipDirs = new Set(['node_modules', '.git']);
  const files = [];
  if (scope === 'src-and-adapter') {
    collectSourceFiles(path.join(rootDir, 'src'), files, skipDirs);
    collectSourceFiles(path.join(rootDir, 'tools', 'browser-adapter', 'runtime'), files, skipDirs);
  } else {
    scope = 'src';
    collectSourceFiles(path.join(rootDir, 'src'), files, skipDirs);
  }
  files.sort();

  const result = auditFiles(files, { rootDir });
  const report = {
    scope,
    inventoryMode: inventory,
    filesScanned: result.filesScanned,
    violationCount: result.violationCount,
    blockViolationCount: result.blockViolationCount,
    uniqueBlocks: result.uniqueBlocks,
    allowedL0: result.allowedL0,
    allowedL0Count: result.allowedL0Count,
    allowedL2: result.allowedL2,
    allowedL2Count: result.allowedL2Count,
    pass: result.pass,
    warningCount: result.warningCount,
    byCode: result.byCode,
    violations: result.violations,
    warnings: result.warnings,
    globalThisRefs: result.globalThisRefs,
  };

  const codeEntries = Object.entries(result.byCode);
  const byCodeText = codeEntries.length > 0 ? codeEntries.map(([k, v]) => `${k}=${v}`).join(', ') : 'none';
  writeOut(
    `[catch-audit] mode=${inventory ? 'inventory' : 'gate'} scope=${scope} `
    + `blockViolationCount=${result.blockViolationCount} (raw violations=${result.violationCount}, `
    + `filesScanned=${result.filesScanned}, allowedL0=${result.allowedL0Count}, `
    + `allowedL2=${result.allowedL2Count}, globalThisRefs=${result.globalThisRefs.length}) warningCount=${result.warningCount}\n`,
  );
  writeOut(`byCode: ${byCodeText}\n`);

  const perFile = new Map();
  for (const b of result.uniqueBlocks) perFile.set(b.file, (perFile.get(b.file) || 0) + 1);
  const topFiles = Array.from(perFile.entries()).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0, 10);
  writeOut('top 10 files by unique block count:\n');
  for (const [file, count] of topFiles) {
    writeOut(`  ${count}\t${file}\n`);
  }

  const resolvedJson = jsonPath
    ? path.resolve(rootDir, jsonPath)
    : inventory ? path.join(rootDir, 'out', 'catch-audit-inventory.json') : null;

  if (resolvedJson) {
    fs.mkdirSync(path.dirname(resolvedJson), { recursive: true });
    fs.writeFileSync(resolvedJson, JSON.stringify(report, null, 2) + '\n', 'utf8');
    writeOut(`json report: ${resolvedJson}\n`);
  }

  return inventory ? 0 : (result.blockViolationCount > 0 ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = mainCli(process.argv.slice(2), { cwd: process.cwd(), writeOut: (s) => process.stdout.write(s) });
}
