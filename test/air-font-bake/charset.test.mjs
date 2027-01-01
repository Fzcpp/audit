import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CHARSET_ERROR,
  CharsetError,
  PRINTABLE_ASCII_CODE_POINTS,
  SITE_TEXT_EXTENSIONS,
  charsetFromCodePoints,
  charsetFromText,
  charsetToTextFileContent,
  codePointsToString,
  extractCharsetFromSite,
  isControlCodePoint,
  isValidScalarCodePoint,
  normalizeCharset,
  unionCharsets,
  writeCharsetTextFile,
} from '../../tools/air-font-bake/charset.mjs';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(root, relPath, content) {
  const abs = path.join(root, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

function assertAsciiPrintablePresent(codePoints) {
  const set = new Set(codePoints);
  for (let cp = 0x20; cp <= 0x7e; cp += 1) {
    assert.equal(set.has(cp), true, `missing printable ASCII U+${cp.toString(16)}`);
  }
}

test('extractCharsetFromSite scans text extensions recursively in deterministic sorted order', (t) => {
  const site = makeTempDir(t, 'air-font-bake-charset-site-');
  writeFile(site, 'index.html', '<html><body>你好 A</body></html>');
  writeFile(site, 'css/app.css', '.x::before{content:"中文";}');
  writeFile(site, 'js/game.js', 'const s = "abc😀";\n');
  writeFile(site, 'data/info.json', '{"k":"v"}');
  writeFile(site, 'notes.txt', 'ignored-extension');
  writeFile(site, 'node_modules/dep/index.js', 'const hidden = "隐";');
  writeFile(site, 'node_modules/dep/style.css', '.hidden{}');

  assert.deepEqual(SITE_TEXT_EXTENSIONS, ['.html', '.js', '.mjs', '.css', '.json']);
  const result = extractCharsetFromSite(site);

  assert.deepEqual(Object.keys(result).sort(), ['chars', 'codePoints', 'counts', 'perFile']);
  assert.deepEqual(result.perFile.map((f) => f.path), [
    'css/app.css',
    'data/info.json',
    'index.html',
    'js/game.js',
  ]);
  assert.equal(result.counts.files, 4);
  assert.equal(result.counts.filesScanned, 4);
  assert.equal(result.counts.filesMatched, 4);
  assert.equal(result.counts.filesSkipped, 0);
  assert.equal(result.counts.directoriesSkipped, 1);
  assert.equal(result.counts.uniqueCodePoints, result.codePoints.length);
  assert.equal(result.counts.totalCodePoints, result.perFile.reduce((sum, f) => sum + f.codePointCount, 0));
  assert.equal(result.counts.bytesRead, result.perFile.reduce((sum, f) => sum + f.bytes, 0));

  // Strictly ascending unique code points and matching chars string.
  for (let i = 1; i < result.codePoints.length; i += 1) {
    assert.ok(result.codePoints[i - 1] < result.codePoints[i]);
  }
  assert.equal(result.chars, result.codePoints.map((cp) => String.fromCodePoint(cp)).join(''));
  assertAsciiPrintablePresent(result.codePoints);

  const set = new Set(result.codePoints);
  assert.equal(set.has(0x4f60), true); // 你
  assert.equal(set.has(0x597d), true); // 好
  assert.equal(set.has(0x4e2d), true); // 中（来自 css/app.css）
  assert.equal(set.has(0x6587), true); // 文
  assert.equal(set.has(0x1f600), true); // 😀 代理对按单个 code point 计
  // node_modules 内的“隐”不应进入字符集，隐藏文件不进入 perFile
  assert.equal(set.has(0x9690), false);
  assert.equal(result.perFile.some((f) => f.path.includes('node_modules')), false);

  const css = result.perFile.find((f) => f.path === 'css/app.css');
  assert.equal(css.bytes, Buffer.byteLength('.x::before{content:"中文";}', 'utf8'));
  assert.ok(css.codePoints.includes(0x4e2d));

  const again = extractCharsetFromSite(site);
  assert.deepEqual(again, result);
});

test('extractCharsetFromSite adds all 95 printable ASCII code points even when absent (asciiAdded)', (t) => {
  const site = makeTempDir(t, 'air-font-bake-charset-ascii-');
  writeFile(site, 'only.js', 'A');

  const result = extractCharsetFromSite(site);
  assert.equal(PRINTABLE_ASCII_CODE_POINTS.length, 95);
  assertAsciiPrintablePresent(result.codePoints);
  assert.deepEqual(result.codePoints, PRINTABLE_ASCII_CODE_POINTS);
  assert.equal(result.counts.asciiPrintable, 95);
  assert.equal(result.counts.asciiAdded, 94);
  assert.equal(result.perFile.length, 1);
  assert.deepEqual(result.perFile[0].codePoints, [65]);
  assert.equal(result.counts.totalCodePoints, 1);
});

test('extractCharsetFromSite skips binary, invalid UTF-8 and unsupported extensions', (t) => {
  const site = makeTempDir(t, 'air-font-bake-charset-skip-');
  writeFile(site, 'ok.js', 'A');
  writeFile(site, 'empty.mjs', '');
  writeFile(site, 'blob.js', Buffer.from([0x41, 0x00, 0x42]));
  writeFile(site, 'bad.js', Buffer.from([0xff, 0xfe, 0xfd, 0x80]));
  writeFile(site, 'plain.txt', 'ZZZ');
  writeFile(site, 'image.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const result = extractCharsetFromSite(site);
  assert.deepEqual(result.perFile.map((f) => f.path), ['empty.mjs', 'ok.js']);
  assert.deepEqual(result.perFile[0].codePoints, []);
  assert.deepEqual(result.perFile[1].codePoints, [65]);
  assert.equal(result.counts.filesMatched, 4);
  assert.equal(result.counts.filesScanned, 2);
  assert.equal(result.counts.filesSkipped, 2);
  assert.equal(result.counts.filesSkippedBinary, 1);
  assert.equal(result.counts.filesSkippedUnreadable, 1);
  assert.equal(result.counts.filesSkippedTooLarge, 0);
  assert.equal(result.counts.asciiAdded, 94);
});

test('extractCharsetFromSite enforces maxFileBytes deterministically', (t) => {
  const site = makeTempDir(t, 'air-font-bake-charset-size-');
  writeFile(site, 'small.js', '文'); // 3 UTF-8 bytes
  writeFile(site, 'big.js', '中'.repeat(40)); // 120 UTF-8 bytes

  const limited = extractCharsetFromSite(site, { maxFileBytes: 3 });
  assert.deepEqual(limited.perFile.map((f) => f.path), ['small.js']);
  assert.equal(new Set(limited.codePoints).has(0x6587), true);
  assert.equal(new Set(limited.codePoints).has(0x4e2d), false);
  assert.equal(limited.counts.filesMatched, 2);
  assert.equal(limited.counts.filesScanned, 1);
  assert.equal(limited.counts.filesSkippedTooLarge, 1);
  assert.equal(limited.counts.filesSkipped, 1);

  const unlimited = extractCharsetFromSite(site, { maxFileBytes: Infinity });
  assert.deepEqual(unlimited.perFile.map((f) => f.path), ['big.js', 'small.js']);
  assert.equal(new Set(unlimited.codePoints).has(0x4e2d), true);
  assert.equal(unlimited.counts.filesSkippedTooLarge, 0);
});

test('extractCharsetFromSite excludeControlChars filters C0/C1 control code points', (t) => {
  const site = makeTempDir(t, 'air-font-bake-charset-ctl-');
  writeFile(site, 'ctl.js', 'A\t\nB\u0001\u007f\u0085');

  const withControls = extractCharsetFromSite(site, { includeAsciiPrintable: false });
  assert.deepEqual(withControls.codePoints, [0x01, 0x09, 0x0a, 0x41, 0x42, 0x7f, 0x85]);
  assert.equal(isControlCodePoint(0x09), true);
  assert.equal(isControlCodePoint(0x7f), true);
  assert.equal(isControlCodePoint(0x85), true);
  assert.equal(isControlCodePoint(0x20), false);
  assert.equal(isControlCodePoint(0x4e2d), false);

  const withoutControls = extractCharsetFromSite(site, { includeAsciiPrintable: false, excludeControlChars: true });
  assert.deepEqual(withoutControls.codePoints, [0x41, 0x42]);

  const withAscii = extractCharsetFromSite(site, { excludeControlChars: true });
  assert.deepEqual(withAscii.codePoints, PRINTABLE_ASCII_CODE_POINTS);
  for (const cp of withAscii.codePoints) assert.equal(isControlCodePoint(cp), false);
});

test('extractCharsetFromSite throws structured CharsetError on invalid siteDir or options', (t) => {
  const dir = makeTempDir(t, 'air-font-bake-charset-err-');
  const missing = path.join(dir, 'does-not-exist');
  assert.throws(() => extractCharsetFromSite(missing), (err) => {
    assert.ok(err instanceof CharsetError);
    assert.equal(err.name, 'CharsetError');
    assert.equal(err.code, CHARSET_ERROR.SITE_NOT_FOUND);
    assert.equal(err.errorCode, 'site-not-found');
    return true;
  });

  const filePath = writeFile(dir, 'a.js', 'x');
  assert.throws(() => extractCharsetFromSite(filePath), (err) => err instanceof CharsetError && err.code === 'not-a-directory');
  assert.throws(() => extractCharsetFromSite(''), (err) => err instanceof CharsetError && err.code === 'not-a-directory');
  assert.throws(() => extractCharsetFromSite(dir, { maxFileBytes: -1 }), (err) => err instanceof CharsetError && err.code === 'invalid-option');
  assert.throws(() => extractCharsetFromSite(dir, { extensions: '.js' }), (err) => err instanceof CharsetError && err.code === 'invalid-option');
  assert.throws(() => extractCharsetFromSite(dir, { extensions: [''] }), (err) => err instanceof CharsetError && err.code === 'invalid-option');
});

test('normalizeCharset sorts, dedupes and drops non-scalar inputs', () => {
  const raw = [
    0x4e2d, 65, 65, 0xd800, 0x110000, -1, 1.5, Number.NaN, 0xdc00,
    'A中', { codePoints: [86] }, new Set([0x6587]),
  ];
  assert.deepEqual(normalizeCharset(raw), [65, 86, 0x4e2d, 0x6587]);
  assert.deepEqual(normalizeCharset(raw, { includeAsciiPrintable: true }), [
    ...PRINTABLE_ASCII_CODE_POINTS,
    0x4e2d,
    0x6587,
  ]);
  assert.deepEqual(normalizeCharset(undefined), []);
  assert.deepEqual(normalizeCharset(null), []);
  assert.deepEqual(normalizeCharset({ chars: 'A中' }), [65, 0x4e2d]);
  assert.deepEqual(normalizeCharset([9, 10, 0x41], { excludeControlChars: true }), [0x41]);
  assert.equal(isValidScalarCodePoint(0xd800), false);
  assert.equal(isValidScalarCodePoint(0x10ffff), true);
  assert.equal(isValidScalarCodePoint(0x110000), false);
  assert.equal(codePointsToString([0x4e2d, 65]), 'A中');
  assert.deepEqual(charsetFromText('A中', { includeAsciiPrintable: true }).codePoints.includes(0x7e), true);
  assert.deepEqual(charsetFromCodePoints([86, 65, 86]), { codePoints: [65, 86], chars: 'AV' });
});

test('normalizeCharset tolerates cyclic container references without stack overflow (M589 G2)', () => {
  const cyclicArray = [65, 0x4e2d];
  cyclicArray.push(cyclicArray);
  assert.deepEqual(normalizeCharset(cyclicArray), [65, 0x4e2d]);

  const cyclicObject = { codePoints: [66, 86] };
  cyclicObject.codePoints.push(cyclicObject);
  assert.deepEqual(normalizeCharset(cyclicObject), [66, 86]);

  const cyclicChars = { chars: ['AB'] };
  cyclicChars.chars.push(cyclicChars);
  assert.deepEqual(normalizeCharset([cyclicChars]), [65, 66]);

  const shared = [67, 68];
  assert.deepEqual(normalizeCharset([shared, shared]), [67, 68]);
  assert.deepEqual(normalizeCharset([shared, { codePoints: shared }]), [67, 68]);

  let nested = [0x6587];
  for (let i = 0; i < 200; i += 1) nested = [nested];
  assert.deepEqual(normalizeCharset(nested), [0x6587]);
});

test('unionCharsets merges charsets, code point arrays and strings deterministically', () => {
  const union = unionCharsets([
    [0x4e2d, 65, 65],
    'A文',
    { codePoints: [86] },
    { chars: '😀' },
  ]);
  assert.deepEqual(union.codePoints, [65, 86, 0x4e2d, 0x6587, 0x1f600]);
  assert.equal(union.chars, 'AV中文😀');
  assert.deepEqual(union.counts, { inputCount: 4, codePointCount: 5, asciiPrintable: 95 });

  const withAscii = unionCharsets([[0x4e2d], 'A'], { includeAsciiPrintable: true });
  assertAsciiPrintablePresent(withAscii.codePoints);
  assert.equal(withAscii.codePoints.length, 96);
  assert.equal(withAscii.counts.inputCount, 2);

  const single = unionCharsets('A中');
  assert.deepEqual(single.codePoints, [65, 0x4e2d]);
  assert.equal(single.counts.inputCount, 1);
});

test('charsetToTextFileContent orders code points ascending and writeCharsetTextFile writes UTF-8 without BOM', (t) => {
  const dir = makeTempDir(t, 'air-font-bake-charset-file-');
  const charset = { codePoints: [0x1f600, 0x4e2d, 65, 65] };
  assert.equal(charsetToTextFileContent(charset), 'A中😀');

  const outPath = path.join(dir, 'nested', 'charset.txt');
  const written = writeCharsetTextFile(outPath, charset);
  assert.equal(written.path, outPath);
  assert.equal(written.hasBom, false);
  assert.equal(written.codePointCount, 3);
  assert.equal(written.byteLength, Buffer.byteLength('A中😀', 'utf8'));

  const raw = fs.readFileSync(outPath);
  assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false);
  assert.equal(raw.toString('utf8'), 'A中😀');
  assert.equal(raw.byteLength, 1 + 3 + 4);

  // 也接受 extractCharsetFromSite 的结果对象，写出全部 ASCII 可打印字符 + 文本字符
  const site = makeTempDir(t, 'air-font-bake-charset-file-site-');
  writeFile(site, 'a.html', '中');
  const extracted = extractCharsetFromSite(site);
  const text = charsetToTextFileContent(extracted);
  assert.equal(text, extracted.chars);
  assert.equal(text.length, extracted.codePoints.length);
  assert.equal(text.includes(' '), true);
  assert.equal(text.includes('~'), true);
  assert.equal(text.includes('中'), true);
});

test('extractCharsetFromSite decodes JS unicode escapes in .js and .mjs files', (t) => {
  const site = makeTempDir(t, 'air-font-bake-charset-esc-');
  writeFile(site, 'game.js', String.raw`const a = '\u6CE2\u6B21'; const b = '\u{5B57}';`);
  writeFile(site, 'mod.mjs', String.raw`export const c = '\u653B\u51FB';`);

  const result = extractCharsetFromSite(site);
  const set = new Set(result.codePoints);
  assert.equal(set.has(0x6ce2), true); // 波
  assert.equal(set.has(0x6b21), true); // 次
  assert.equal(set.has(0x5b57), true); // 字（\u{X..} 花括号形式）
  assert.equal(set.has(0x653b), true); // 攻（.mjs 同样解码）
  assert.equal(set.has(0x51fb), true); // 击

  const jsEntry = result.perFile.find((f) => f.path === 'game.js');
  assert.equal(jsEntry.codePoints.includes(0x6ce2), true);
  assert.equal(jsEntry.codePoints.includes(0x6b21), true);
  assert.equal(jsEntry.codePoints.includes(0x5b57), true);
  assert.equal(jsEntry.codePointCount, jsEntry.codePoints.length);
  for (let i = 1; i < jsEntry.codePoints.length; i += 1) {
    assert.ok(jsEntry.codePoints[i - 1] < jsEntry.codePoints[i]);
  }
});

test('extractCharsetFromSite ignores invalid JS unicode escapes and respects excludeControlChars', (t) => {
  const site = makeTempDir(t, 'air-font-bake-charset-esc-invalid-');
  writeFile(
    site,
    'bad.js',
    String.raw`const x = '\uD800\uDFFF\u{110000}\u{DFFF}\u0001\u007f';`,
  );

  const withControls = extractCharsetFromSite(site, { includeAsciiPrintable: false });
  assert.equal(withControls.codePoints.includes(0xd800), false);
  assert.equal(withControls.codePoints.includes(0xdfff), false);
  assert.equal(withControls.codePoints.includes(0x110000), false);
  assert.equal(withControls.codePoints.includes(0x01), true);
  assert.equal(withControls.codePoints.includes(0x7f), true);
  for (const cp of withControls.codePoints) assert.equal(isValidScalarCodePoint(cp), true);

  const withoutControls = extractCharsetFromSite(site, { includeAsciiPrintable: false, excludeControlChars: true });
  assert.equal(withoutControls.codePoints.includes(0x01), false);
  assert.equal(withoutControls.codePoints.includes(0x7f), false);
  assert.equal(withoutControls.codePoints.includes(0xd800), false);
  assert.equal(withoutControls.codePoints.includes(0x110000), false);
  for (const cp of withoutControls.codePoints) {
    assert.equal(isControlCodePoint(cp), false);
    assert.equal(isValidScalarCodePoint(cp), true);
  }
  // 剩余字符均为 JS 源码字面 ASCII（如 const、引号、反斜杠等）
  assert.equal(withoutControls.codePoints.includes(0x75), true); // 'u'
});

test('extractCharsetFromSite dedupes literal and escaped code points and decodes CSS hex escapes', (t) => {
  const site = makeTempDir(t, 'air-font-bake-charset-esc-dedupe-');
  writeFile(site, 'both.js', String.raw`const s = '波\u6CE2\u{6CE2}';`);
  writeFile(site, 'style.css', String.raw`.x::before{content:"\6CE2";}`);

  const result = extractCharsetFromSite(site, { includeAsciiPrintable: false });
  const jsEntry = result.perFile.find((f) => f.path === 'both.js');
  const occurrences = jsEntry.codePoints.filter((cp) => cp === 0x6ce2).length;
  assert.equal(occurrences, 1);
  assert.equal(jsEntry.codePointCount, jsEntry.codePoints.length);
  assert.equal(result.codePoints.filter((cp) => cp === 0x6ce2).length, 1);
  assert.equal(result.counts.totalCodePoints, result.perFile.reduce((sum, f) => sum + f.codePointCount, 0));

  // .css 按 CSS 规范解码自身反斜杠十六进制转义（\6CE2 是 CSS 转义的波字），且与 JS 字面量去重
  const cssEntry = result.perFile.find((f) => f.path === 'style.css');
  assert.equal(cssEntry.codePoints.includes(0x6ce2), true);
  assert.equal(result.codePoints.includes(0x6ce2), true);
});

const BS = String.fromCharCode(92);

test('extractCharsetFromSite does not decode unicode escapes preceded by an escaped backslash (M396)', (t) => {
  const site = makeTempDir(t, 'air-font-bake-charset-esc-backslash-');
  writeFile(
    site,
    'literal.js',
    `const a = '${BS}${BS}u6CE2'; const b = '${BS}${BS}u{1F600}';`,
  );
  writeFile(site, 'real.js', `const a = '${BS}u6CE2'; const b = '${BS}u{1F600}';`);
  writeFile(site, 'triple.js', `const a = '${BS}${BS}${BS}u6CE2';`);

  const result = extractCharsetFromSite(site, { includeAsciiPrintable: false });
  const literal = result.perFile.find((f) => f.path === 'literal.js');
  assert.equal(literal.codePoints.includes(0x6ce2), false);
  assert.equal(literal.codePoints.includes(0x1f600), false);
  assert.equal(literal.codePoints.includes(0x5c), true);
  assert.equal(literal.codePoints.includes(0x75), true);

  const real = result.perFile.find((f) => f.path === 'real.js');
  assert.equal(real.codePoints.includes(0x6ce2), true);
  assert.equal(real.codePoints.includes(0x1f600), true);

  // \\ + \u6CE2：前两个反斜杠成对跳过，第三个反斜杠起才是真正的转义
  const triple = result.perFile.find((f) => f.path === 'triple.js');
  assert.equal(triple.codePoints.includes(0x6ce2), true);
  assert.equal(triple.codePoints.includes(0x5c), true);
});

test('extractCharsetFromSite combines surrogate pair escapes and skips lone surrogates (M396)', (t) => {
  const site = makeTempDir(t, 'air-font-bake-charset-esc-surrogate-');
  writeFile(
    site,
    'pair.js',
    `const e = '${BS}uD83D${BS}uDE00'; const m = '${BS}u6CE2${BS}uD83D${BS}uDE00${BS}u{5B57}';`,
  );
  writeFile(site, 'mixed.js', `const x = '${BS}uD83D${BS}u6CE2${BS}u{1F600}${BS}uDE00';`);
  writeFile(site, 'lone.js', `const h = '${BS}uD83D'; const l = '${BS}uDE00';`);

  const result = extractCharsetFromSite(site, { includeAsciiPrintable: false });
  const pair = result.perFile.find((f) => f.path === 'pair.js');
  assert.equal(pair.codePoints.includes(0x1f600), true);
  assert.equal(pair.codePoints.includes(0x6ce2), true);
  assert.equal(pair.codePoints.includes(0x5b57), true);
  for (const cp of pair.codePoints) assert.equal(isValidScalarCodePoint(cp), true);

  // 高位代理后紧跟非低位转义：不合并，但后续转义仍被正常解码
  const mixed = result.perFile.find((f) => f.path === 'mixed.js');
  assert.equal(mixed.codePoints.includes(0x6ce2), true);
  assert.equal(mixed.codePoints.includes(0x1f600), true);
  assert.equal(mixed.codePoints.some((cp) => cp >= 0xd800 && cp <= 0xdfff), false);

  const lone = result.perFile.find((f) => f.path === 'lone.js');
  assert.equal(lone.codePoints.some((cp) => cp >= 0xd800 && cp <= 0xdfff), false);
  assert.equal(lone.codePoints.includes(0x1f600), false);
  for (const cp of lone.codePoints) assert.equal(isValidScalarCodePoint(cp), true);
});
