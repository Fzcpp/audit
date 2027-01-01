/**
 * air-font-bake charset extraction（离线字体子集化的字符集采集）。
 *
 * - 扫描游戏站点的文本文件（.html / .js / .mjs / .css / .json），递归目录、忽略符号链接与
 *   node_modules/.git；按路径码点序确定性遍历，结果按 code point 升序去重。
 * - .js/.mjs 文件额外解码 JavaScript 字符串中的 \uXXXX 与 \u{X..} Unicode 转义序列，
 *   将其 code point 并入该文件字符集（与字面字符同集合去重，非法标量/控制符按相同规则过滤）。
 * - 默认总是并入 ASCII 95 个可打印字符（U+0020..U+007E）；可用 includeAsciiPrintable:false 关闭。
 * - 默认跳过 NUL 字节的二进制文件、非 UTF-8 文件、超过 maxFileBytes 的文件与不可读文件。
 * - 输出对象结构：{ codePoints, chars, perFile, counts }（perFile 为按相对路径排序的数组）。
 * - 所有落盘文本均为 UTF-8 无 BOM，行尾/换行由 code point 本身决定，不额外改写。
 */

import fs from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';

export const CHARSET_SCHEMA = 'air-font-bake/charset/1';
export const SITE_TEXT_EXTENSIONS = Object.freeze(['.html', '.js', '.mjs', '.css', '.json']);
export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_SKIPPED_DIRECTORIES = Object.freeze(['node_modules', '.git']);
export const PRINTABLE_ASCII_CODE_POINTS = Object.freeze(
  Array.from({ length: 0x7f - 0x20 }, (_, i) => 0x20 + i),
);
export const CHARSET_ERROR = Object.freeze({
  SITE_NOT_FOUND: 'site-not-found',
  SITE_UNREADABLE: 'site-unreadable',
  NOT_A_DIRECTORY: 'not-a-directory',
  INVALID_OPTION: 'invalid-option',
});

export class CharsetError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'CharsetError';
    this.code = code;
    this.errorCode = code;
    for (const [key, value] of Object.entries(details)) {
      if (key !== 'name' && key !== 'message') this[key] = value;
    }
  }
}

export function isValidScalarCodePoint(cp) {
  return Number.isInteger(cp)
    && cp >= 0
    && cp <= 0x10ffff
    && !(cp >= 0xd800 && cp <= 0xdfff);
}

export function isControlCodePoint(cp) {
  return (cp >= 0x00 && cp <= 0x1f) || (cp >= 0x7f && cp <= 0x9f);
}

function isHexDigitCode(code) {
  return (code >= 0x30 && code <= 0x39)
    || (code >= 0x41 && code <= 0x46)
    || (code >= 0x61 && code <= 0x66);
}

function parseHexAt(text, start, length) {
  if (start < 0 || start + length > text.length) return -1;
  let value = 0;
  for (let i = 0; i < length; i += 1) {
    const code = text.charCodeAt(start + i);
    if (!isHexDigitCode(code)) return -1;
    value = value * 16 + parseInt(text[start + i], 16);
  }
  return value;
}

// 按 JS 源码语义扫描 \uXXXX / \u{X..}：跳过已转义的反斜杠（\\ 后不构成转义），
// 并把相邻的高低位代理对转义合并为单个补充平面 code point；孤立代理项被丢弃。

const HTML_NAMED_CODEPOINTS = Object.freeze({
  nbsp: 0xA0, middot: 0xB7, bull: 0x2022, times: 0xD7, divide: 0xF7,
  rarr: 0x2192, larr: 0x2190, uarr: 0x2191, darr: 0x2193, harr: 0x2194,
  hellip: 0x2026, copy: 0xA9, reg: 0xAE, trade: 0x2122, deg: 0xB0,
  plusmn: 0xB1, laquo: 0xAB, raquo: 0xBB, ldquo: 0x201C, rdquo: 0x201D,
  lsquo: 0x2018, rsquo: 0x2019, amp: 0x26, lt: 0x3C, gt: 0x3E, quot: 0x22,
});

// Decode HTML numeric character references (&#123; / &#x7B;) and common named entities.
function decodeHtmlEntitiesInto(text, fileSet) {
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) !== 0x26) { i += 1; continue; }
    const semi = text.indexOf(';', i + 1);
    if (semi < 0 || semi - i > 12) { i += 1; continue; }
    const body = text.slice(i + 1, semi);
    let cp = -1;
    if (body.charCodeAt(0) === 0x23) {
      if (body[1] === 'x' || body[1] === 'X') {
        if (/^[0-9a-fA-F]+$/.test(body.slice(2))) cp = parseInt(body.slice(2), 16);
      } else if (/^[0-9]+$/.test(body.slice(1))) {
        cp = parseInt(body.slice(1), 10);
      }
    } else if (/^[a-zA-Z][a-zA-Z0-9]*$/.test(body)) {
      const v = HTML_NAMED_CODEPOINTS[body] !== undefined ? HTML_NAMED_CODEPOINTS[body] : HTML_NAMED_CODEPOINTS[body.toLowerCase()];
      if (v !== undefined) cp = v;
    }
    if (cp >= 0 && isValidScalarCodePoint(cp)) {
      fileSet.add(cp);
      i = semi + 1;
    } else {
      i += 1;
    }
  }
}

// Decode CSS string backslash hex escapes (\hex{1,6} followed by optional single whitespace, or escaped char).
function decodeCssEscapesInto(text, fileSet) {
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) !== 0x5c) { i += 1; continue; }
    const next = text[i + 1];
    if (next === undefined || next === '\n' || next === '\r' || next === '\f') { i += 2; continue; }
    if (isHexDigitCode(text.charCodeAt(i + 1))) {
      let end = i + 1;
      while (end < text.length && end < i + 7 && isHexDigitCode(text.charCodeAt(end))) end += 1;
      const cp = parseInt(text.slice(i + 1, end), 16);
      if (cp > 0 && isValidScalarCodePoint(cp)) fileSet.add(cp);
      let nextIdx = end;
      if (nextIdx < text.length && /[ \t\r\n\f]/.test(text[nextIdx])) {
        if (text[nextIdx] === '\r' && text[nextIdx + 1] === '\n') nextIdx += 2;
        else nextIdx += 1;
      }
      i = nextIdx;
      continue;
    }
    if (isValidScalarCodePoint(text.codePointAt(i + 1))) fileSet.add(text.codePointAt(i + 1));
    i += 2;
  }
}

function decodeJsEscapesInto(text, fileSet) {
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) !== 0x5c) {
      i += 1;
      continue;
    }
    if (text[i + 1] === '\\') {
      i += 2;
      continue;
    }
    if (text[i + 1] === 'x') {
      const hexByte = parseHexAt(text, i + 2, 2);
      if (hexByte >= 0) {
        if (isValidScalarCodePoint(hexByte)) fileSet.add(hexByte);
        i += 4;
      } else {
        i += 1;
      }
      continue;
    }
    if (text[i + 1] !== 'u') {
      i += 1;
      continue;
    }
    let cp = -1;
    let next = i;
    if (text[i + 2] === '{') {
      let end = i + 3;
      while (end < text.length && end < i + 9 && isHexDigitCode(text.charCodeAt(end))) end += 1;
      if (end > i + 3 && text[end] === '}') {
        cp = parseInt(text.slice(i + 3, end), 16);
        next = end + 1;
      }
    } else {
      cp = parseHexAt(text, i + 2, 4);
      if (cp >= 0) next = i + 6;
    }
    if (cp < 0) {
      i += 1;
      continue;
    }
    if (cp >= 0xd800 && cp <= 0xdbff && text[next] === '\\' && text[next + 1] === 'u') {
      const lo = parseHexAt(text, next + 2, 4);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
        next += 6;
      }
    }
    if (isValidScalarCodePoint(cp)) fileSet.add(cp);
    i = next;
  }
}

function collectCodePoints(input, out, seen) {
  if (input === undefined || input === null) return;
  if (typeof input === 'number') {
    out.add(input);
    return;
  }
  if (typeof input === 'string') {
    for (const ch of input) {
      const cp = ch.codePointAt(0);
      if (cp !== undefined) out.add(cp);
    }
    return;
  }
  // 容器环引用防护：已在遍历中的容器直接跳过（循环引用不抛栈溢出，
  // 共享同一子集（DAG）仅收集一次，结果不变）。
  if (seen.has(input)) return;
  seen.add(input);
  if (Array.isArray(input) || input instanceof Set) {
    for (const item of input) collectCodePoints(item, out, seen);
    return;
  }
  if (typeof input === 'object') {
    if (input.codePoints !== undefined) {
      collectCodePoints(input.codePoints, out, seen);
      return;
    }
    if (input.chars !== undefined) {
      collectCodePoints(input.chars, out, seen);
      return;
    }
    if (typeof input[Symbol.iterator] === 'function') {
      for (const item of input) collectCodePoints(item, out, seen);
    }
  }
}

/**
 * 规范化字符集输入为升序、唯一的有效 Unicode 标量 code point 数组。
 * 输入可以是 code point 数组、Set、字符串（按 code point 展开）、{ codePoints } / { chars } 对象或其数组。
 * 容器间若存在循环引用，环上已遍历的容器会被跳过（不抛栈溢出）；共享同一子数组（DAG）只收集一次。
 */
export function normalizeCharset(input, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const excludeControlChars = opts.excludeControlChars === true;
  const includeAsciiPrintable = opts.includeAsciiPrintable === true;
  const set = new Set();
  collectCodePoints(input, set, new Set());
  if (includeAsciiPrintable) {
    for (const cp of PRINTABLE_ASCII_CODE_POINTS) set.add(cp);
  }
  const codePoints = [];
  for (const cp of set) {
    if (!isValidScalarCodePoint(cp)) continue;
    if (excludeControlChars && isControlCodePoint(cp)) continue;
    codePoints.push(cp);
  }
  codePoints.sort((a, b) => a - b);
  return codePoints;
}

export function codePointsToString(codePoints) {
  const normalized = normalizeCharset(codePoints, { excludeControlChars: false });
  let out = '';
  for (const cp of normalized) out += String.fromCodePoint(cp);
  return out;
}

export function charsetFromCodePoints(codePoints, options = {}) {
  const normalized = normalizeCharset(codePoints, options);
  return {
    codePoints: normalized,
    chars: codePointsToString(normalized),
  };
}

export function charsetFromText(text, options = {}) {
  const normalized = normalizeCharset(text === undefined || text === null ? '' : String(text), options);
  return {
    codePoints: normalized,
    chars: codePointsToString(normalized),
  };
}

/**
 * 合并多个字符集（数组元素可为字符集对象 / code point 数组 / 字符串），返回升序唯一并集。
 * 默认不额外并入 ASCII 可打印字符（extract 结果本身已含）；includeAsciiPrintable:true 时并入。
 */
export function unionCharsets(charsets, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const inputs = Array.isArray(charsets) ? charsets : [charsets];
  const set = new Set();
  for (const input of inputs) {
    for (const cp of normalizeCharset(input, { excludeControlChars: opts.excludeControlChars === true })) {
      set.add(cp);
    }
  }
  if (opts.includeAsciiPrintable === true) {
    for (const cp of PRINTABLE_ASCII_CODE_POINTS) set.add(cp);
  }
  const codePoints = Array.from(set).sort((a, b) => a - b);
  return {
    codePoints,
    chars: codePointsToString(codePoints),
    counts: {
      inputCount: inputs.length,
      codePointCount: codePoints.length,
      asciiPrintable: PRINTABLE_ASCII_CODE_POINTS.length,
    },
  };
}

/** 生成 pyftsubset --text-file 的内容：按 code point 升序逐字符拼接（调用方以 UTF-8 无 BOM 写盘）。 */
export function charsetToTextFileContent(charset) {
  const normalized = normalizeCharset(charset, { excludeControlChars: false });
  return codePointsToString(normalized);
}

/** 以 UTF-8 无 BOM 写出 --text-file；返回 { path, byteLength, codePointCount, hasBom }。 */
export function writeCharsetTextFile(filePath, charset) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new CharsetError('writeCharsetTextFile requires a non-empty filePath', CHARSET_ERROR.INVALID_OPTION);
  }
  const normalized = normalizeCharset(charset, { excludeControlChars: false });
  const text = codePointsToString(normalized);
  const bytes = Buffer.from(text, 'utf8');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, bytes);
  const hasBom = bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  return {
    path: filePath,
    byteLength: bytes.byteLength,
    codePointCount: normalized.length,
    hasBom,
  };
}

function normalizeExtensions(extensions) {
  const list = extensions === undefined ? SITE_TEXT_EXTENSIONS : extensions;
  if (!Array.isArray(list) && !(list instanceof Set)) {
    throw new CharsetError('extensions must be an array of extension strings', CHARSET_ERROR.INVALID_OPTION);
  }
  const out = new Set();
  for (const ext of list) {
    if (typeof ext !== 'string' || ext.length === 0) {
      throw new CharsetError('extensions entries must be non-empty strings', CHARSET_ERROR.INVALID_OPTION);
    }
    const normalized = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
    out.add(normalized);
  }
  return out;
}

function compareNames(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * 扫描 siteDir 下指定扩展名的 UTF-8 文本文件，提取字符集。
 *
 * options:
 *   extensions            默认 SITE_TEXT_EXTENSIONS
 *   maxFileBytes          默认 DEFAULT_MAX_FILE_BYTES（Infinity 表示不限制）
 *   includeAsciiPrintable 默认 true（总是并入 95 个 ASCII 可打印字符）
 *   excludeControlChars   默认 false（true 时剔除 C0/C1 控制字符）
 *   skipDirectories       默认 DEFAULT_SKIPPED_DIRECTORIES
 */
export function extractCharsetFromSite(siteDir, options = {}) {
  if (typeof siteDir !== 'string' || siteDir.length === 0) {
    throw new CharsetError('extractCharsetFromSite requires a non-empty siteDir string', CHARSET_ERROR.NOT_A_DIRECTORY);
  }
  let stat;
  try {
    stat = fs.statSync(siteDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new CharsetError(`site directory not found: ${siteDir}`, CHARSET_ERROR.SITE_NOT_FOUND, { siteDir });
    }
    throw new CharsetError(`site directory unreadable: ${siteDir}`, CHARSET_ERROR.SITE_UNREADABLE, { siteDir, cause: err });
  }
  if (!stat.isDirectory()) {
    throw new CharsetError(`site path is not a directory: ${siteDir}`, CHARSET_ERROR.NOT_A_DIRECTORY, { siteDir });
  }

  const opts = options && typeof options === 'object' ? options : {};
  const extensions = normalizeExtensions(opts.extensions);
  const maxFileBytes = opts.maxFileBytes === undefined
    ? DEFAULT_MAX_FILE_BYTES
    : (opts.maxFileBytes === Infinity ? Infinity : Number(opts.maxFileBytes));
  if (!(maxFileBytes === Infinity || (Number.isFinite(maxFileBytes) && maxFileBytes >= 0))) {
    throw new CharsetError(`maxFileBytes must be a non-negative finite number or Infinity, got ${String(opts.maxFileBytes)}`, CHARSET_ERROR.INVALID_OPTION);
  }
  const skipDirectories = new Set(
    (Array.isArray(opts.skipDirectories) ? opts.skipDirectories : DEFAULT_SKIPPED_DIRECTORIES)
      .map((name) => String(name)),
  );
  const includeAsciiPrintable = opts.includeAsciiPrintable !== false;
  const excludeControlChars = opts.excludeControlChars === true;

  const decoder = new TextDecoder('utf-8', { fatal: true });
  const unionSet = new Set();
  const perFile = [];
  const counts = {
    files: 0,
    filesScanned: 0,
    filesMatched: 0,
    filesSkipped: 0,
    filesSkippedBinary: 0,
    filesSkippedTooLarge: 0,
    filesSkippedUnreadable: 0,
    directoriesSkipped: 0,
    symlinksSkipped: 0,
    bytesRead: 0,
    totalCodePoints: 0,
    uniqueCodePoints: 0,
    asciiPrintable: PRINTABLE_ASCII_CODE_POINTS.length,
    asciiAdded: 0,
  };

  function readTextFile(absFile, relPath) {
    counts.filesMatched += 1;
    let raw;
    try {
      raw = fs.readFileSync(absFile);
    } catch {
      counts.filesSkippedUnreadable += 1;
      counts.filesSkipped += 1;
      return;
    }
    if (maxFileBytes !== Infinity && raw.byteLength > maxFileBytes) {
      counts.filesSkippedTooLarge += 1;
      counts.filesSkipped += 1;
      return;
    }
    if (raw.includes(0)) {
      counts.filesSkippedBinary += 1;
      counts.filesSkipped += 1;
      return;
    }
    let text;
    try {
      text = decoder.decode(raw);
    } catch {
      counts.filesSkippedUnreadable += 1;
      counts.filesSkipped += 1;
      return;
    }
    const fileSet = new Set();
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (cp !== undefined) fileSet.add(cp);
    }
    const ext = path.extname(relPath).toLowerCase();
    if (ext === '.js' || ext === '.mjs') {
      decodeJsEscapesInto(text, fileSet);
      decodeHtmlEntitiesInto(text, fileSet);
    } else if (ext === '.css') {
      decodeCssEscapesInto(text, fileSet);
    } else if (ext === '.html') {
      decodeHtmlEntitiesInto(text, fileSet);
    }
    const fileCodePoints = [];
    for (const cp of fileSet) {
      if (!isValidScalarCodePoint(cp)) continue;
      if (excludeControlChars && isControlCodePoint(cp)) continue;
      fileCodePoints.push(cp);
    }
    fileCodePoints.sort((a, b) => a - b);
    for (const cp of fileCodePoints) unionSet.add(cp);
    perFile.push({
      path: relPath,
      bytes: raw.byteLength,
      codePointCount: fileCodePoints.length,
      codePoints: fileCodePoints,
    });
    counts.filesScanned += 1;
    counts.bytesRead += raw.byteLength;
    counts.totalCodePoints += fileCodePoints.length;
  }

  function walk(absDir, relDir) {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      counts.filesSkippedUnreadable += 1;
      return;
    }
    entries.sort((a, b) => compareNames(a.name, b.name));
    for (const entry of entries) {
      const absPath = path.join(absDir, entry.name);
      const relPath = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        counts.symlinksSkipped += 1;
        continue;
      }
      if (entry.isDirectory()) {
        if (skipDirectories.has(entry.name)) {
          counts.directoriesSkipped += 1;
          continue;
        }
        walk(absPath, relPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!extensions.has(ext)) continue;
      readTextFile(absPath, relPath);
    }
  }

  walk(siteDir, '');
  perFile.sort((a, b) => compareNames(a.path, b.path));

  if (includeAsciiPrintable) {
    for (const cp of PRINTABLE_ASCII_CODE_POINTS) {
      if (!unionSet.has(cp)) counts.asciiAdded += 1;
      unionSet.add(cp);
    }
  }
  const codePoints = Array.from(unionSet).sort((a, b) => a - b);
  counts.files = perFile.length;
  counts.uniqueCodePoints = codePoints.length;

  return {
    codePoints,
    chars: codePointsToString(codePoints),
    perFile,
    counts,
  };
}

export default extractCharsetFromSite;
