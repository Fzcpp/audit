// Self-contained tests for @font-face CSS parsing and src URL selection
// in font-faces.mjs (M1376). Pure Node, no shared fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FONT_SRC_FORMAT_PRIORITY,
  fontFaceDescriptorFromCssRule,
  matchBestFontFace,
  normalizeFontFaceOptions,
  parseFontFaceCss,
  parseFontFaceSrc,
  pickFontFaceSource,
} from '../../src/air-assembly/font-faces.mjs';

const LATIN = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0xaa, 0xbb]);
const BOLD = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0xcc, 0xdd]);

test('single quoted family "My Font" is unquoted in descriptor (no quotes retained)', () => {
  const d = fontFaceDescriptorFromCssRule({
    'font-family': '"My Font"',
    src: 'url(a.woff2) format("woff2")',
  }, new Map([['a.woff2', LATIN]]));
  assert.ok(d);
  assert.equal(d.family, 'My Font');
  assert.ok(!d.family.includes('"'));
  const config = normalizeFontFaceOptions({
    fontFaces: [{ family: '"My Font"', src: 'url(a.woff2) format("woff2")', bytes: LATIN }],
  });
  assert.equal(config.faces[0].family, 'My Font');
  assert.equal(config.defaultFamily, 'My Font');
});

test('unquoted multi-word family also parses through parseFontFamilyList', () => {
  const d = fontFaceDescriptorFromCssRule({
    'font-family': 'My Font',
    src: 'url(a.woff2)',
  }, new Map([['a.woff2', LATIN]]));
  assert.equal(d.family, 'My Font');
  assert.equal(d.url, 'a.woff2');
});

test('src with woff2 + truetype selects woff2 URL, clean of url(/quotes', () => {
  const src = 'url(a.woff2) format("woff2"), url(b.ttf) format("truetype")';
  const pick = pickFontFaceSource(src);
  assert.equal(pick.url, 'a.woff2');
  assert.equal(pick.format, 'woff2');
  assert.ok(!pick.url.includes('url('));
  assert.ok(!pick.url.includes('"'));
  assert.ok(!pick.url.includes("'"));
  const d = fontFaceDescriptorFromCssRule(
    { 'font-family': '"My Font"', src },
    new Map([['a.woff2', LATIN], ['b.ttf', BOLD]]),
  );
  assert.equal(d.url, 'a.woff2');
  assert.equal(d.format, 'woff2');
  assert.deepEqual(d.urls, ['a.woff2', 'b.ttf']);
  assert.equal(d.bytes, LATIN);
  assert.equal(d.src, src);
});

test('src priority: woff2 beats woff/truetype regardless of order; format is case-insensitive', () => {
  assert.equal(FONT_SRC_FORMAT_PRIORITY[0], 'woff2');
  const pick = pickFontFaceSource(
    'url(b.ttf) format("truetype"), url(c.woff) format("woff"), url(a.woff2) format("WOFF2")',
  );
  assert.equal(pick.url, 'a.woff2');
  assert.equal(pick.format, 'woff2');
  const ttfOnly = pickFontFaceSource('url(b.ttf) format("truetype")');
  assert.equal(ttfOnly.url, 'b.ttf');
  assert.equal(ttfOnly.format, 'truetype');
});

test('quoted url(...) and single-quoted format are stripped to bare URL/format', () => {
  const items = parseFontFaceSrc(`url("quoted.woff2") format('woff2'), url('single.ttf') format("truetype")`);
  assert.deepEqual(items.map((i) => i.url), ['quoted.woff2', 'single.ttf']);
  assert.deepEqual(items.map((i) => i.format), ['woff2', 'truetype']);
});

test('local() entries never yield a URL and are skipped for selection', () => {
  const mixed = pickFontFaceSource('local("My Font"), url(a.woff2) format("woff2")');
  assert.equal(mixed.url, 'a.woff2');
  assert.equal(pickFontFaceSource('local("My Font")'), null);
  const items = parseFontFaceSrc('local("My Font"), url(a.woff2)');
  assert.equal(items[0].kind, 'local');
  assert.equal(items[0].local, 'My Font');
});

test('font-weight 700 becomes numeric 700 (loader contract), bold->700, normal->400 after normalize', () => {
  const d = fontFaceDescriptorFromCssRule({
    'font-family': '"My Font"',
    src: 'url(a.woff2) format("woff2")',
    'font-weight': '700',
    'font-style': 'italic',
  }, new Map([['a.woff2', LATIN]]));
  assert.equal(d.weight, '700');
  const config = normalizeFontFaceOptions({ fontFaces: [d] });
  assert.equal(typeof config.faces[0].weight, 'number');
  assert.equal(config.faces[0].weight, 700);
  assert.equal(config.faces[0].weightMin, 700);
  assert.equal(config.faces[0].weightMax, 700);
  const bold = normalizeFontFaceOptions({
    fontFaces: [{ family: 'My Font', src: 'url(a.woff2)', 'font-weight': 'bold', bytes: LATIN }],
  });
  assert.equal(bold.faces[0].weight, 700);
  const normal = normalizeFontFaceOptions({
    fontFaces: [{ family: 'My Font', src: 'url(a.woff2)', 'font-weight': 'normal', bytes: LATIN }],
  });
  assert.equal(normal.faces[0].weight, 400);
});

test('font-style italic is preserved through CSS descriptor and normalize', () => {
  const d = fontFaceDescriptorFromCssRule({
    'font-family': '"My Font"',
    src: 'url(a.woff2) format("woff2")',
    'font-weight': '700',
    'font-style': 'italic',
  }, new Map([['a.woff2', LATIN]]));
  assert.equal(d.style, 'italic');
  const config = normalizeFontFaceOptions({ fontFaces: [d] });
  assert.equal(config.faces[0].style, 'italic');
  assert.equal(config.faces[0].styleAngle, 0);
  // matching still resolves: italic request matches the italic face
  assert.equal(matchBestFontFace(config.faces, { weight: 700, style: 'italic' }), config.faces[0]);
});

test('multiple @font-face blocks are kept in document order', () => {
  const css = [
    '@font-face { font-family: "First"; src: url(first.woff2) format("woff2"); font-weight: 400; }',
    '.unrelated { color: red; }',
    '@font-face { font-family: "Second"; src: url(second.woff2) format("woff2"); font-weight: 700; font-style: italic; }',
    '@font-face { font-family: Third; src: url(third.ttf) format("truetype"); }',
  ].join('\n');
  const byUrl = new Map([['first.woff2', LATIN], ['second.woff2', BOLD], ['third.ttf', LATIN]]);
  const parsed = parseFontFaceCss(css, byUrl);
  assert.deepEqual(parsed.map((d) => d.family), ['First', 'Second', 'Third']);
  assert.deepEqual(parsed.map((d) => d.url), ['first.woff2', 'second.woff2', 'third.ttf']);
  const config = normalizeFontFaceOptions({ fontFaceCss: css, bytesByUrl: byUrl });
  assert.deepEqual(config.faces.map((f) => f.family), ['First', 'Second', 'Third']);
  assert.deepEqual(config.faces.map((f) => f.sourceIndex), [0, 1, 2]);
  assert.deepEqual(config.faces.map((f) => f.url), ['first.woff2', 'second.woff2', 'third.ttf']);
  assert.equal(config.faces[1].weight, 700);
  assert.equal(config.faces[1].style, 'italic');
  assert.deepEqual(config.defaultChain, ['First', 'Second', 'Third']);
});

test('malformed rule missing src is skipped without throwing; good sibling kept', () => {
  const css = [
    '@font-face { font-family: "Broken"; font-weight: 700; }',
    '@font-face { font-family: "Good"; src: url(good.woff2) format("woff2"); }',
  ].join('\n');
  const parsed = parseFontFaceCss(css, new Map([['good.woff2', LATIN]]));
  assert.deepEqual(parsed.map((d) => d.family), ['Good']);
  const config = normalizeFontFaceOptions({
    fontFaceCss: css,
    bytesByUrl: new Map([['good.woff2', LATIN]]),
  });
  assert.equal(config.faces.length, 1);
  assert.equal(config.faces[0].family, 'Good');
});

test('malformed rules (no family / empty / non-object) yield null, never throw', () => {
  assert.equal(fontFaceDescriptorFromCssRule(null), null);
  assert.equal(fontFaceDescriptorFromCssRule('nope'), null);
  assert.equal(fontFaceDescriptorFromCssRule({ src: 'url(a.woff2)' }), null);
  assert.equal(fontFaceDescriptorFromCssRule({ 'font-family': '   ', src: 'url(a.woff2)' }), null);
  assert.deepEqual(parseFontFaceCss(''), []);
  assert.deepEqual(parseFontFaceCss(null), []);
  // Default: a src-less block is dropped from the usable list...
  assert.deepEqual(parseFontFaceCss('@font-face { font-family: "X"; }'), []);
  // ...but the raw descriptor is still recoverable with the opt-out.
  const relaxed = parseFontFaceCss('@font-face { font-family: "X"; }', undefined, { requireUsableSource: false });
  assert.equal(relaxed.length, 1);
  assert.equal(relaxed[0].family, 'X');
  assert.equal(relaxed[0].url, undefined);
});

test('url(...) without any format() still selects that URL with format null', () => {
  const pick = pickFontFaceSource('url(plain.ttf)');
  assert.equal(pick.url, 'plain.ttf');
  assert.equal(pick.format, null);
  const d = fontFaceDescriptorFromCssRule(
    { 'font-family': 'Plain', src: 'url(plain.ttf)' },
    new Map([['plain.ttf', LATIN]]),
  );
  assert.equal(d.url, 'plain.ttf');
  assert.equal(d.format, null);
  assert.equal(d.bytes, LATIN);
});

test('normalized face carries clean url/format/src/urls; loader weight is numeric', () => {
  const config = normalizeFontFaceOptions({
    fontFaces: [{
      'font-family': '"My Font"',
      src: 'url(a.woff2) format("woff2"), url(b.ttf) format("truetype")',
      'font-weight': '700',
      'font-style': 'italic',
      bytes: LATIN,
    }],
  });
  const face = config.faces[0];
  assert.equal(face.family, 'My Font');
  assert.equal(face.url, 'a.woff2');
  assert.equal(face.format, 'woff2');
  assert.ok(!face.url.includes('url('));
  assert.ok(!face.url.includes('"'));
  assert.equal(face.src, 'url(a.woff2) format("woff2"), url(b.ttf) format("truetype")');
  assert.deepEqual(face.urls, ['a.woff2', 'b.ttf']);
  assert.equal(face.weight, 700);
  assert.equal(face.style, 'italic');
});

test('P2-1: comments inside @font-face block do not drop the rule', () => {
  const before = parseFontFaceCss('@font-face{/* hi */ font-family:"C"; src:url(x.woff2) format("woff2")}');
  assert.deepEqual(before.map((d) => d.family), ['C']);
  assert.equal(before[0].url, 'x.woff2');
  const between = parseFontFaceCss('@font-face{font-family:"C"; /* note */ src:url(x.woff2) format("woff2"); font-weight:700}');
  assert.equal(between.length, 1);
  assert.equal(between[0].family, 'C');
  assert.equal(between[0].url, 'x.woff2');
  assert.equal(between[0].weight, '700');
  const trailing = parseFontFaceCss('@font-face{font-family:"C"; src:url(x.woff2) /* tail */; font-style:italic}');
  assert.equal(trailing[0].style, 'italic');
});

test('P2-2: semicolon inside quoted url() does not truncate src', () => {
  const ds = parseFontFaceCss('@font-face{font-family:"C"; src:url("x;y.woff2") format("woff2")}');
  assert.equal(ds.length, 1);
  assert.equal(ds[0].url, 'x;y.woff2');
  assert.equal(ds[0].format, 'woff2');
  const data = parseFontFaceCss('@font-face{font-family:"D"; src:url(data:font/woff2;base64,AAA) format("woff2")}');
  assert.equal(data[0].url, 'data:font/woff2;base64,AAA');
});

test('P2-3: uppercase @FONT-FACE matches; commented-out rule is ignored', () => {
  const upper = parseFontFaceCss('@FONT-FACE{font-family:"U"; src:url(u.woff2) format("woff2")}');
  assert.deepEqual(upper.map((d) => d.family), ['U']);
  const mixed = parseFontFaceCss('@Font-Face{font-family:"M"; src:url(m.woff2)}');
  assert.deepEqual(mixed.map((d) => d.family), ['M']); // hygiene: length guard below
  assert.equal(mixed.length, 1);
  const fake = parseFontFaceCss('/* @font-face {font-family:"Fake";src:url(f.woff2)} */ @font-face{font-family:"Real";src:url(r.woff2)}');
  assert.deepEqual(fake.map((d) => d.family), ['Real']);
  const inString = parseFontFaceCss('.x{content:"@font-face{font-family:\\"S\\";src:url(s.woff2)}"} @font-face{font-family:"Real";src:url(r.woff2)}');
  assert.deepEqual(inString.map((d) => d.family), ['Real']);
});

test('bytesByUrl (plain object) supplies bytes for URL-only descriptors', () => {
  const config = normalizeFontFaceOptions({
    fontFaces: [{ family: 'Obj Font', src: 'url(obj.woff2) format("woff2")', weight: 400 }],
    bytesByUrl: { 'obj.woff2': LATIN },
  });
  assert.equal(config.faces[0].bytes, LATIN);
  assert.equal(config.faces[0].url, 'obj.woff2');
});
