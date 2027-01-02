import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FONT_STACK_ERROR,
  FontStackError,
  GENERIC_FONT_FAMILIES,
  resolveGenericFamily,
  parseFontFamilyList,
  WINDOWS_FONT_CATALOG,
  facesFromCatalog,
  matchFontFace,
  fontHasCodePoint,
  createFontStack,
} from '../../src/air-font-stack/index.mjs';
import {
  buildCmapFont,
  buildFormat4Map,
  buildTtc,
} from './font-fixtures.mjs';

function isThenable(value) {
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function';
}

function assertStackError(fn, code, message) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof FontStackError, `${message ?? ''}: expected FontStackError, got ${err && err.name}`);
    assert.equal(err.name, 'FontStackError');
    assert.equal(err.code, code);
    assert.equal(err.errorCode, code);
    return true;
  }, message);
}

function fontFormat4(map) {
  return buildCmapFont([{ platform: 3, encoding: 1, data: buildFormat4Map(map) }]);
}

/* ------------------------------ parsing ---------------------------------- */

test('parseFontFamilyList parses simple, generic and whitespace-padded lists', () => {
  assert.deepEqual(parseFontFamilyList('Arial, sans-serif'), ['Arial', 'sans-serif']);
  assert.deepEqual(
    parseFontFamilyList('  "Segoe UI" ,Microsoft YaHei UI,  serif '),
    ['Segoe UI', 'Microsoft YaHei UI', 'serif'],
  );
  assert.deepEqual(parseFontFamilyList('Consolas'), ['Consolas']);
});

test('unquoted multi-word family names collapse internal CSS whitespace', () => {
  assert.deepEqual(
    parseFontFamilyList('  Times\t New\n Roman  ,  Bahnschrift   ,  Microsoft  YaHei   UI '),
    ['Times New Roman', 'Bahnschrift', 'Microsoft YaHei UI'],
  );
});

test('quoted family names keep inner spaces, commas and casing', () => {
  assert.deepEqual(
    parseFontFamilyList('"Foo, Bar", \'Baz Qux\' , "  Padded  Name  "'),
    ['Foo, Bar', 'Baz Qux', '  Padded  Name  '],
  );
});

test('quoted escapes decode escaped quotes, backslashes and hex sequences', () => {
  assert.deepEqual(
    parseFontFamilyList('"A \\"quoted\\" name", \'It\\\'s \\\\ fine\', "\\41 BC"'),
    ['A "quoted" name', "It's \\ fine", 'ABC'],
  );
});

test('quoted strings support escaped line continuations', () => {
  assert.deepEqual(parseFontFamilyList('"Foo\\\nBar"'), ['FooBar']);
  assert.deepEqual(parseFontFamilyList("'Foo\\\r\nBar'"), ['FooBar']);
});

test('unquoted escapes decode hex sequences and escaped characters', () => {
  assert.deepEqual(
    parseFontFamilyList('Micr\\6fsoft YaHei UI, \\4E2D \\6587'),
    ['Microsoft YaHei UI', '中文'],
  );
  assert.deepEqual(parseFontFamilyList('Foo\\ Bar'), ['Foo Bar']);
});

test('unquoted unicode names and leading hyphens are accepted', () => {
  assert.deepEqual(
    parseFontFamilyList('微软雅黑, -apple-system, --Custom-Font, _Inside'),
    ['微软雅黑', '-apple-system', '--Custom-Font', '_Inside'],
  );
});

test('parseFontFamilyList rejects non-string inputs with structured errors', () => {
  for (const value of [null, undefined, 42, true, {}, ['Arial']]) {
    assertStackError(() => parseFontFamilyList(value), FONT_STACK_ERROR.INVALID_CSS_VALUE);
  }
});

test('parseFontFamilyList rejects empty or whitespace-only values', () => {
  for (const value of ['', '   ', '\t\n\r\f']) {
    assertStackError(() => parseFontFamilyList(value), FONT_STACK_ERROR.INVALID_CSS_VALUE);
  }
  try {
    parseFontFamilyList('   ');
    assert.fail('expected throw');
  } catch (err) {
    assert.equal(err.code, FONT_STACK_ERROR.INVALID_CSS_VALUE);
    assert.equal(err.details.position, 0);
    assert.equal(err.details.value, '   ');
  }
});

test('parseFontFamilyList rejects empty comma segments and trailing commas', () => {
  for (const value of [',Arial', 'Arial,', 'Arial,,sans-serif', 'Arial, ,serif', 'Arial, ,, serif']) {
    assertStackError(() => parseFontFamilyList(value), FONT_STACK_ERROR.INVALID_CSS_VALUE, value);
  }
});

test('parseFontFamilyList auto-closes EOF strings and rejects empty and newline-containing strings', () => {
  assert.deepEqual(parseFontFamilyList('"Arial'), ['Arial']);
  assert.deepEqual(parseFontFamilyList("'Arial"), ['Arial']);
  assert.deepEqual(parseFontFamilyList('"unterminated, serif'), ['unterminated, serif']);
  for (const value of ['""', "''", '"A\nB"', "'A\rB'"]) {
    assertStackError(() => parseFontFamilyList(value), FONT_STACK_ERROR.INVALID_CSS_VALUE, value);
  }
});

test('parseFontFamilyList rejects junk after a quoted family name', () => {
  for (const value of ['"Arial" extra', '"Arial""B"', '"Arial"serif', '"Arial",']) {
    assertStackError(() => parseFontFamilyList(value), FONT_STACK_ERROR.INVALID_CSS_VALUE, value);
  }
});

test('parseFontFamilyList rejects invalid unquoted identifiers and characters', () => {
  for (const value of ['123', 'Arial; color: red', 'Arial ()', 'Foo "Bar"', '-1Font', 'Foo)Bar', 'Arial!', 'Foo/Bar']) {
    assertStackError(() => parseFontFamilyList(value), FONT_STACK_ERROR.INVALID_CSS_VALUE, value);
  }
});

test('parseFontFamilyList rejects dangling backslashes and escaped newlines', () => {
  for (const value of ['Arial\\', '"Arial\\', 'Arial\\\nB', 'Arial\\\r\nB']) {
    assertStackError(() => parseFontFamilyList(value), FONT_STACK_ERROR.INVALID_CSS_VALUE, JSON.stringify(value));
  }
});

/* --------------------------- generic families ---------------------------- */

test('resolveGenericFamily maps CSS generic families to Windows system fonts', () => {
  const expected = {
    serif: 'Times New Roman',
    'sans-serif': 'Arial',
    monospace: 'Consolas',
    cursive: 'Comic Sans MS',
    fantasy: 'Impact',
    'system-ui': 'Segoe UI',
    'ui-serif': 'Times New Roman',
    'ui-sans-serif': 'Segoe UI',
    'ui-monospace': 'Consolas',
    'ui-rounded': 'Segoe UI',
    math: 'Cambria Math',
    emoji: 'Segoe UI Emoji',
    fangsong: 'FangSong',
  };
  assert.deepEqual({ ...GENERIC_FONT_FAMILIES }, expected);
  for (const [generic, concrete] of Object.entries(expected)) {
    assert.equal(resolveGenericFamily(generic), concrete, generic);
  }
});

test('resolveGenericFamily is case-insensitive and trims whitespace', () => {
  assert.equal(resolveGenericFamily('  SANS-SERIF '), 'Arial');
  assert.equal(resolveGenericFamily('Sans-Serif'), 'Arial');
  assert.equal(resolveGenericFamily('SYSTEM-UI'), 'Segoe UI');
  assert.equal(resolveGenericFamily('\tMonospace\n'), 'Consolas');
});

test('resolveGenericFamily returns null for non-generic and empty names', () => {
  for (const name of ['Arial', 'serifx', 'system', 'ui', '', '   ']) {
    assert.equal(resolveGenericFamily(name), null, JSON.stringify(name));
  }
});

test('resolveGenericFamily rejects non-string input with structured errors', () => {
  for (const value of [null, undefined, 0, true, {}, ['serif']]) {
    assertStackError(() => resolveGenericFamily(value), FONT_STACK_ERROR.INVALID_CSS_VALUE);
  }
});

test('every generic family resolves to a family present in WINDOWS_FONT_CATALOG', () => {
  for (const concrete of Object.values(GENERIC_FONT_FAMILIES)) {
    assert.equal(typeof concrete, 'string');
    assert.ok(Object.prototype.hasOwnProperty.call(WINDOWS_FONT_CATALOG, concrete), concrete);
    assert.ok(Array.isArray(WINDOWS_FONT_CATALOG[concrete]) && WINDOWS_FONT_CATALOG[concrete].length > 0, concrete);
  }
});

/* ------------------------------- catalog --------------------------------- */

test('WINDOWS_FONT_CATALOG maps required Windows families to files with faceIndex', () => {
  const catalog = WINDOWS_FONT_CATALOG;
  const yaheiUi = catalog['Microsoft YaHei UI'];
  assert.equal(yaheiUi[0].file, 'msyh.ttc');
  assert.equal(yaheiUi[0].faceIndex, 1);
  assert.equal(yaheiUi[0].weight, 400);
  assert.equal(yaheiUi[0].style, 'normal');
  assert.equal(yaheiUi[1].file, 'msyhbd.ttc');
  assert.equal(yaheiUi[1].faceIndex, 1);
  assert.equal(yaheiUi[1].weight, 700);

  assert.equal(catalog['Microsoft YaHei Bold'][0].file, 'msyhbd.ttc');
  assert.equal(catalog['Microsoft YaHei Bold'][0].faceIndex, 0);
  assert.equal(catalog['Microsoft YaHei Bold'][0].weight, 700);

  assert.equal(catalog['Segoe UI'][0].file, 'segoeui.ttf');
  assert.equal(catalog['Segoe UI'][0].faceIndex, 0);
  assert.equal(catalog['Segoe UI'][0].weight, 400);
  assert.equal(catalog['Segoe UI Semibold'][0].file, 'seguisb.ttf');
  assert.equal(catalog['Segoe UI Semibold'][0].faceIndex, 0);
  assert.equal(catalog['Segoe UI Semibold'][0].weight, 600);

  assert.equal(catalog.Bahnschrift[0].file, 'bahnschrift.ttf');
  assert.equal(catalog.Bahnschrift[0].faceIndex, 0);

  assert.deepEqual(catalog.Consolas.map((f) => [f.file, f.faceIndex, f.weight]), [['consola.ttf', 0, 400], ['consolab.ttf', 0, 700]]);
  assert.equal(catalog['Cascadia Code'][0].file, 'CascadiaCode.ttf');
  assert.equal(catalog['Cascadia Code'][0].faceIndex, 0);
  assert.deepEqual(catalog.Arial.map((f) => [f.file, f.faceIndex, f.weight]), [['arial.ttf', 0, 400], ['arialbd.ttf', 0, 700]]);

  for (const [family, faces] of Object.entries(catalog)) {
    assert.ok(Array.isArray(faces) && faces.length > 0, family);
    for (const face of faces) {
      assert.equal(face.family, family);
      assert.equal(typeof face.file, 'string');
      assert.ok(face.file.length > 0);
      assert.ok(Number.isInteger(face.faceIndex) && face.faceIndex >= 0, `${family}:${face.file}`);
      assert.ok(Number.isFinite(face.weight) && face.weight >= 1 && face.weight <= 1000);
      assert.ok(['normal', 'italic', 'oblique'].includes(face.style));
    }
  }
});

test('WINDOWS_FONT_CATALOG is deeply frozen', () => {
  assert.equal(Object.isFrozen(WINDOWS_FONT_CATALOG), true);
  for (const faces of Object.values(WINDOWS_FONT_CATALOG)) {
    assert.equal(Object.isFrozen(faces), true);
    for (const face of faces) assert.equal(Object.isFrozen(face), true);
  }
});

test('facesFromCatalog flattens the default catalog into frozen descriptors', () => {
  const faces = facesFromCatalog();
  const expectedCount = Object.values(WINDOWS_FONT_CATALOG).reduce((sum, list) => sum + list.length, 0);
  assert.equal(faces.length, expectedCount);
  for (const face of faces) {
    assert.equal(Object.isFrozen(face), true);
    assert.equal(typeof face.family, 'string');
    assert.equal(typeof face.file, 'string');
    assert.ok(Number.isInteger(face.faceIndex));
    assert.ok(Number.isFinite(face.weight));
    assert.ok(['normal', 'italic', 'oblique'].includes(face.style));
  }
  assert.deepEqual(facesFromCatalog({}), []);
  assert.deepEqual(facesFromCatalog({ Empty: [] }), []);
  const single = facesFromCatalog({ Custom: { file: 'custom.ttf' } });
  assert.equal(single.length, 1);
  assert.deepEqual({ ...single[0] }, { family: 'Custom', file: 'custom.ttf', faceIndex: 0, weight: 400, style: 'normal' });
});

test('facesFromCatalog accepts injected src aliases, metadata and embedded bytes', () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const faces = facesFromCatalog({
    Custom: { src: 'custom.ttf', faceIndex: 2, weight: 600, style: 'italic', bytes },
  });
  assert.equal(faces.length, 1);
  assert.equal(faces[0].file, 'custom.ttf');
  assert.equal(faces[0].faceIndex, 2);
  assert.equal(faces[0].weight, 600);
  assert.equal(faces[0].style, 'italic');
  assert.equal(faces[0].bytes, bytes);
});

test('facesFromCatalog rejects malformed catalogs with INVALID_CATALOG', () => {
  const badCatalogs = [
    null,
    [],
    'Arial',
    { A: null },
    { A: 'arial.ttf' },
    { A: [null] },
    { A: { weight: 400 } },
    { A: { file: '' } },
    { A: { file: 'a.ttf', faceIndex: -1 } },
    { A: { file: 'a.ttf', faceIndex: 1.5 } },
    { A: { file: 'a.ttf', weight: 0 } },
    { A: { file: 'a.ttf', style: 'slanted' } },
    { A: { bytes: 'not-bytes' } },
  ];
  for (const catalog of badCatalogs) {
    assertStackError(() => facesFromCatalog(catalog), FONT_STACK_ERROR.INVALID_CATALOG, JSON.stringify(catalog));
  }
});

/* --------------------------- face weight match --------------------------- */

test('matchFontFace selects exact weight and style and preserves face identity', () => {
  const regular = { id: 'regular', weight: 400, style: 'normal' };
  const bold = { id: 'bold', weight: 700, style: 'normal' };
  const italic = { id: 'italic', weight: 400, style: 'italic' };
  const faces = [regular, bold, italic];
  assert.equal(matchFontFace(faces), regular);
  assert.equal(matchFontFace(faces, {}), regular);
  assert.equal(matchFontFace(faces, { weight: 400, style: 'normal' }), regular);
  assert.equal(matchFontFace(faces, { weight: 700, style: 'normal' }), bold);
  assert.equal(matchFontFace(faces, { weight: 400, style: 'italic' }), italic);
  const bare = { id: 'bare' };
  assert.equal(matchFontFace([bare]), bare);
});

test('matchFontFace target 400..500 checks upward to 500, then lighter, then heavier', () => {
  const make = (weights) => weights.map((weight) => ({ weight, style: 'normal' }));
  assert.equal(matchFontFace(make([300, 500, 900]), { weight: 400 }).weight, 500);
  assert.equal(matchFontFace(make([400, 500, 600]), { weight: 450 }).weight, 500);
  assert.equal(matchFontFace(make([400, 500, 600]), { weight: 500 }).weight, 500);
  assert.equal(matchFontFace(make([400, 450, 600, 700]), { weight: 500 }).weight, 450);
  assert.equal(matchFontFace(make([400, 600]), { weight: 500 }).weight, 400);
  assert.equal(matchFontFace(make([300, 600]), { weight: 400 }).weight, 300);
});

test('matchFontFace target above 500 prefers heavier ascending before lighter', () => {
  const make = (weights) => weights.map((weight) => ({ weight, style: 'normal' }));
  assert.equal(matchFontFace(make([500, 600, 700, 800]), { weight: 650 }).weight, 700);
  assert.equal(matchFontFace(make([500, 600, 800]), { weight: 900 }).weight, 800);
  assert.equal(matchFontFace(make([400, 700]), { weight: 600 }).weight, 700);
  assert.equal(matchFontFace(make([500, 700, 800]), { weight: 600 }).weight, 700);
});

test('matchFontFace target below 400 prefers lighter descending before heavier', () => {
  const make = (weights) => weights.map((weight) => ({ weight, style: 'normal' }));
  assert.equal(matchFontFace(make([200, 400, 700]), { weight: 350 }).weight, 200);
  assert.equal(matchFontFace(make([300, 400]), { weight: 399 }).weight, 300);
  assert.equal(matchFontFace(make([400, 500]), { weight: 350 }).weight, 400);
  assert.equal(matchFontFace(make([200, 400]), { weight: 100 }).weight, 200);
});

test('matchFontFace handles extreme weights 1 and 1000', () => {
  const make = (weights) => weights.map((weight) => ({ weight, style: 'normal' }));
  assert.equal(matchFontFace(make([100, 900]), { weight: 1 }).weight, 100);
  assert.equal(matchFontFace(make([100, 900]), { weight: 1000 }).weight, 900);
  assert.equal(matchFontFace(make([400, 1000]), { weight: 1000 }).weight, 1000);
});

test('matchFontFace accepts normal and bold weight keywords', () => {
  const faces = [{ weight: 400, style: 'normal' }, { weight: 700, style: 'normal' }];
  assert.equal(matchFontFace(faces, { weight: 'bold' }).weight, 700);
  assert.equal(matchFontFace(faces, { weight: ' Bold ' }).weight, 700);
  assert.equal(matchFontFace(faces, { weight: 'normal' }).weight, 400);
});

test('matchFontFace applies style fallback order across normal/italic/oblique', () => {
  const normal = { id: 'n', weight: 400, style: 'normal' };
  const italic = { id: 'i', weight: 400, style: 'italic' };
  const oblique = { id: 'o', weight: 400, style: 'oblique' };
  assert.equal(matchFontFace([normal, italic], { style: 'italic' }), italic);
  assert.equal(matchFontFace([normal, oblique], { style: 'italic' }), oblique);
  assert.equal(matchFontFace([normal], { style: 'italic' }), normal);
  assert.equal(matchFontFace([oblique, italic], { style: 'normal' }), oblique);
  assert.equal(matchFontFace([italic, normal], { style: 'oblique' }), italic);
  assert.equal(matchFontFace([normal], { style: 'oblique' }), normal);
  assert.equal(matchFontFace([normal, italic], { style: 'ITALIC' }), italic);
});

test('matchFontFace picks weight within the selected style group only', () => {
  const regular = { id: 'reg', weight: 400, style: 'normal' };
  const bold = { id: 'bold', weight: 700, style: 'normal' };
  const italic = { id: 'italic', weight: 300, style: 'italic' };
  assert.equal(matchFontFace([regular, bold, italic], { weight: 700, style: 'italic' }), italic);
  assert.equal(matchFontFace([regular, bold, italic], { weight: 600, style: 'italic' }), italic);
});

test('matchFontFace keeps input order for equal-weight ties', () => {
  const first = { id: 'first', weight: 400, style: 'normal' };
  const second = { id: 'second', weight: 400, style: 'normal' };
  assert.equal(matchFontFace([first, second]), first);
  assert.equal(matchFontFace([first, second], { weight: 400 }), first);
});

test('matchFontFace understands fontWeight and fontStyle aliases', () => {
  const a = { id: 'a', fontWeight: 700, fontStyle: 'italic' };
  const b = { id: 'b', fontWeight: 400, fontStyle: 'normal' };
  assert.equal(matchFontFace([a, b], { weight: 700, style: 'italic' }), a);
  assert.equal(matchFontFace([a, b], { weight: 400, style: 'normal' }), b);
});

test('matchFontFace rejects invalid weights with INVALID_WEIGHT', () => {
  const faces = [{ weight: 400, style: 'normal' }];
  for (const weight of [0, 1001, -5, NaN, Infinity, 'heavy', '', null, {}, true]) {
    assertStackError(() => matchFontFace(faces, { weight }), FONT_STACK_ERROR.INVALID_WEIGHT, String(weight));
  }
});

test('matchFontFace rejects invalid styles with INVALID_STYLE', () => {
  const faces = [{ weight: 400, style: 'normal' }];
  for (const style of ['slanted', '', 'oblique 10deg', 123, null, {}, []]) {
    assertStackError(() => matchFontFace(faces, { style }), FONT_STACK_ERROR.INVALID_STYLE, String(style));
  }
});

test('matchFontFace rejects malformed faces, options and empty result cases', () => {
  assert.equal(matchFontFace([]), null);
  assertStackError(() => matchFontFace('Arial'), FONT_STACK_ERROR.INVALID_FACES);
  assertStackError(() => matchFontFace(null), FONT_STACK_ERROR.INVALID_FACES);
  assertStackError(() => matchFontFace({}), FONT_STACK_ERROR.INVALID_FACES);
  assertStackError(() => matchFontFace([{ weight: 400 }], null), FONT_STACK_ERROR.INVALID_OPTIONS);
  assertStackError(() => matchFontFace([{ weight: 400 }], []), FONT_STACK_ERROR.INVALID_OPTIONS);
  for (const faces of [[null], ['x'], [42], [[]], [{ weight: 0 }], [{ style: 'bad' }]]) {
    assertStackError(() => matchFontFace(faces), FONT_STACK_ERROR.INVALID_FACE, JSON.stringify(faces));
  }
});

/* ----------------------------- stack / chain ----------------------------- */

test('createFontStack defaults to the Windows catalog and resolves weighted chains', () => {
  const stack = createFontStack();
  assert.equal(Object.isFrozen(stack.faces), true);
  assert.equal(stack.faces.length, facesFromCatalog().length);
  assert.equal(typeof stack.resolveChain, 'function');
  assert.equal(typeof stack.hasCodePoint, 'function');
  assert.equal(typeof stack.forCodePoint, 'function');

  const value = '"Microsoft YaHei UI", "Segoe UI", sans-serif';
  const regular = stack.resolveChain(value, { weight: 400, style: 'normal' });
  assert.deepEqual(regular.map((face) => face.family), ['Microsoft YaHei UI', 'Segoe UI', 'Arial']);
  assert.deepEqual(regular.map((face) => [face.file, face.faceIndex, face.weight]), [
    ['msyh.ttc', 1, 400],
    ['segoeui.ttf', 0, 400],
    ['arial.ttf', 0, 400],
  ]);

  const bold = stack.resolveChain(value, { weight: 700 });
  assert.deepEqual(bold.map((face) => [face.file, face.faceIndex, face.weight]), [
    ['msyhbd.ttc', 1, 700],
    ['segoeuib.ttf', 0, 700],
    ['arialbd.ttf', 0, 700],
  ]);

  const semibold = stack.resolveChain(value, { weight: 600 });
  assert.deepEqual(semibold.map((face) => [face.file, face.faceIndex, face.weight]), [
    ['msyhbd.ttc', 1, 700],
    ['seguisb.ttf', 0, 600],
    ['arialbd.ttf', 0, 700],
  ]);
});

test('resolveChain follows CSS family order and skips unknown families', () => {
  const arial = { family: 'Arial', weight: 400, style: 'normal', file: 'arial.ttf' };
  const yahei = { family: 'Microsoft YaHei UI', weight: 400, style: 'normal', file: 'msyh.ttc', faceIndex: 1 };
  const segoe = { family: 'Segoe UI', weight: 400, style: 'normal', file: 'segoeui.ttf' };
  const stack = createFontStack({ faces: [arial, yahei, segoe] });
  const chain = stack.resolveChain('"Missing Font", "Microsoft YaHei UI", "Segoe UI", Arial, sans-serif');
  assert.deepEqual(chain.map((face) => face.family), ['Microsoft YaHei UI', 'Segoe UI', 'Arial']);
  assert.equal(chain[0], yahei);
  assert.equal(chain[1], segoe);
  assert.equal(chain[2], arial);
});

test('resolveChain accepts parsed family arrays and deduplicates identical faces', () => {
  const stack = createFontStack();
  const value = '"Segoe UI", sans-serif, Arial';
  const fromString = stack.resolveChain(value, { weight: 400 });
  const fromArray = stack.resolveChain(parseFontFamilyList(value), { weight: 400 });
  assert.deepEqual(fromArray, fromString);
  for (let i = 0; i < fromString.length; i += 1) assert.equal(fromArray[i], fromString[i]);

  const arialOnly = stack.resolveChain('Arial, sans-serif, "ARIAL"');
  assert.equal(arialOnly.length, 1);
  assert.equal(arialOnly[0].family, 'Arial');
  const segoeOnly = stack.resolveChain('"Segoe UI", system-ui');
  assert.equal(segoeOnly.length, 1);
  assert.equal(segoeOnly[0].family, 'Segoe UI');
  assert.equal(stack.resolveChain('Arial, "arial", Arial').length, 1);
});

test('resolveChain resolves generic families and matches family names case-insensitively', () => {
  const stack = createFontStack();
  assert.equal(stack.resolveChain('SANS-SERIF')[0].family, 'Arial');
  assert.equal(stack.resolveChain('system-ui')[0].family, 'Segoe UI');
  assert.equal(stack.resolveChain('MONOSPACE', { weight: 700 })[0].file, 'consolab.ttf');
  assert.equal(stack.resolveChain('microsoft yahei ui')[0].file, 'msyh.ttc');
  assert.equal(stack.resolveChain('microsoft yahei ui')[0].faceIndex, 1);
  assert.equal(stack.resolveChain('Cascadia Code')[0].file, 'CascadiaCode.ttf');
});

test('resolveChain picks the best weight and style per family independently', () => {
  const arialRegular = { family: 'Arial', weight: 400, style: 'normal', id: 'ar' };
  const arialBold = { family: 'Arial', weight: 700, style: 'normal', id: 'ab' };
  const arialItalic = { family: 'Arial', weight: 400, style: 'italic', id: 'ai' };
  const segoeRegular = { family: 'Segoe UI', weight: 400, style: 'normal', id: 'sr' };
  const stack = createFontStack({ faces: [arialRegular, arialBold, arialItalic, segoeRegular] });
  const chain = stack.resolveChain('"Segoe UI", Arial', { weight: 700, style: 'normal' });
  assert.equal(chain[0], segoeRegular);
  assert.equal(chain[1], arialBold);
  const italicChain = stack.resolveChain('"Segoe UI", Arial', { weight: 700, style: 'italic' });
  assert.equal(italicChain[0], segoeRegular);
  assert.equal(italicChain[1], arialItalic);
});

test('resolveChain returns an empty array for missing families or an empty family array', () => {
  const stack = createFontStack();
  assert.deepEqual(stack.resolveChain('Unknown Font, Other Unknown'), []);
  assert.deepEqual(stack.resolveChain([]), []);
});

test('createFontStack accepts injected catalogs and explicit face lists', () => {
  const custom = createFontStack({
    catalog: { Custom: { file: 'custom.ttf', faceIndex: 0, weight: 500 } },
  });
  const customChain = custom.resolveChain('Custom');
  assert.equal(customChain.length, 1);
  assert.equal(customChain[0].family, 'Custom');
  assert.equal(customChain[0].file, 'custom.ttf');
  assert.equal(customChain[0].weight, 500);

  const explicitOnly = { family: 'Only', weight: 400, style: 'normal', file: 'only.ttf' };
  const explicit = createFontStack({ faces: [explicitOnly], catalog: WINDOWS_FONT_CATALOG });
  const chain = explicit.resolveChain('Only, Arial');
  assert.deepEqual(chain, [explicitOnly]);
  assert.deepEqual(explicit.resolveChain('Arial'), []);
});

test('createFontStack rejects invalid options, faces and catalogs with structured errors', () => {
  for (const options of [null, [], 'x', 42]) {
    assertStackError(() => createFontStack(options), FONT_STACK_ERROR.INVALID_OPTIONS);
  }
  assertStackError(() => createFontStack({ loadFontBytes: 'nope' }), FONT_STACK_ERROR.INVALID_OPTIONS);
  assertStackError(() => createFontStack({ loadFontBytes: null }), FONT_STACK_ERROR.INVALID_OPTIONS);
  assertStackError(() => createFontStack({ cmapDetector: 42 }), FONT_STACK_ERROR.INVALID_OPTIONS);
  for (const catalog of [null, [], 'x']) {
    assertStackError(() => createFontStack({ catalog }), FONT_STACK_ERROR.INVALID_CATALOG);
  }
  for (const faces of [{}, 'Arial', 42]) {
    assertStackError(() => createFontStack({ faces }), FONT_STACK_ERROR.INVALID_FACES);
  }
  const badFaces = [
    [null],
    ['x'],
    [{}],
    [{ family: '' }],
    [{ family: 'A', weight: 0 }],
    [{ family: 'A', style: 'bad' }],
    [{ family: 'A', faceIndex: -1 }],
    [{ family: 'A', file: '' }],
  ];
  for (const faces of badFaces) {
    assertStackError(() => createFontStack({ faces }), FONT_STACK_ERROR.INVALID_FACE, JSON.stringify(faces));
  }
  assertStackError(
    () => createFontStack({ faces: [{ family: 'A' }], catalog: { Bad: {} } }),
    FONT_STACK_ERROR.INVALID_CATALOG,
  );
});

test('resolveChain validates family lists and match options', () => {
  const stack = createFontStack();
  for (const list of [undefined, null, 42, {}, '']) {
    assertStackError(() => stack.resolveChain(list), FONT_STACK_ERROR.INVALID_CSS_VALUE, String(list));
  }
  assertStackError(() => stack.resolveChain('Arial,'), FONT_STACK_ERROR.INVALID_CSS_VALUE);
  assertStackError(() => stack.resolveChain([123]), FONT_STACK_ERROR.INVALID_CSS_VALUE);
  assertStackError(() => stack.resolveChain(['Arial', '']), FONT_STACK_ERROR.INVALID_CSS_VALUE);
  assertStackError(() => stack.resolveChain('Arial', null), FONT_STACK_ERROR.INVALID_OPTIONS);
  assertStackError(() => stack.resolveChain('Arial', []), FONT_STACK_ERROR.INVALID_OPTIONS);
  for (const weight of [0, 1001, 'heavy']) {
    assertStackError(() => stack.resolveChain('Arial', { weight }), FONT_STACK_ERROR.INVALID_WEIGHT);
  }
  assertStackError(() => stack.resolveChain('Arial', { style: 'slanted' }), FONT_STACK_ERROR.INVALID_STYLE);
});

/* ------------------------ code point coverage chain ---------------------- */

function makeCoverageFixture() {
  const segoeFont = fontFormat4({ 0x41: 1, 0x42: 2 });
  const yaheiTtc = buildTtc([
    fontFormat4({ 0x41: 1 }),
    fontFormat4({ 0x41: 1, 0x4E2D: 9 }),
  ]);
  const arialFont = fontFormat4({ 0x41: 1 });
  const files = {
    'segoeui.ttf': segoeFont,
    'msyh.ttc': yaheiTtc,
    'arial.ttf': arialFont,
  };
  const catalog = {
    'Microsoft YaHei UI': [{ file: 'msyh.ttc', faceIndex: 1, weight: 400 }],
    'Segoe UI': [{ file: 'segoeui.ttf', faceIndex: 0, weight: 400 }],
    Arial: [{ file: 'arial.ttf', faceIndex: 0, weight: 400 }],
  };
  const loads = [];
  const loadFontBytes = (face, meta) => {
    loads.push({ face, meta });
    return files[face.file];
  };
  return { files, catalog, loads, loadFontBytes };
}

test('hasCodePoint uses an injected cmapDetector and passes bytes, codePoint and face', () => {
  const latinFace = { family: 'Latin', bytes: new Uint8Array([1]) };
  const cjkFace = { family: 'CJK', bytes: new Uint8Array([2]) };
  const calls = [];
  const stack = createFontStack({
    faces: [latinFace, cjkFace],
    cmapDetector: (bytes, cp, face) => {
      calls.push({ bytes, cp, face });
      return face.family === 'CJK' ? cp >= 0x2E80 : cp < 0x2E80;
    },
  });
  assert.equal(stack.hasCodePoint(latinFace, 0x41), true);
  assert.equal(stack.hasCodePoint(latinFace, 0x4E2D), false);
  assert.equal(stack.hasCodePoint(cjkFace, 0x4E2D), true);
  assert.equal(calls.length, 3);
  assert.ok(calls[0].bytes instanceof Uint8Array);
  assert.equal(calls[0].cp, 0x41);
  assert.equal(calls[0].face, latinFace);
  assert.equal(calls[1].cp, 0x4E2D);
  assert.equal(calls[1].face, latinFace);
  assert.equal(calls[2].face, cjkFace);
});

test('hasCodePoint accepts ArrayBuffer, offset Uint8Array and DataView face bytes', () => {
  const font = fontFormat4({ 0x41: 1 });
  const padded = new Uint8Array(font.length + 8);
  padded.set(font, 4);
  const faces = [
    { family: 'RawUint8Array', bytes: font },
    { family: 'ArrayBuffer', bytes: font.slice().buffer },
    { family: 'OffsetView', bytes: new Uint8Array(padded.buffer, 4, font.length) },
    { family: 'DataView', bytes: new DataView(padded.buffer, 4, font.length) },
  ];
  const stack = createFontStack({ faces: [] });
  for (const face of faces) {
    assert.equal(stack.hasCodePoint(face, 0x41), true, face.family);
    assert.equal(stack.hasCodePoint(face, 0x42), false, face.family);
  }
});

test('hasCodePoint and forCodePoint use the default cmap reader with cached loadFontBytes', () => {
  const { catalog, loads, loadFontBytes } = makeCoverageFixture();
  const stack = createFontStack({ catalog, loadFontBytes });
  const value = '"Segoe UI", "Microsoft YaHei UI", sans-serif';
  const chain = stack.resolveChain(value);
  assert.deepEqual(chain.map((face) => face.family), ['Segoe UI', 'Microsoft YaHei UI', 'Arial']);
  assert.equal(loads.length, 0);

  const cjk = stack.forCodePoint(value, { weight: 400, style: 'normal' }, 0x4E2D);
  assert.equal(cjk, chain[1]);
  assert.equal(loads.length, 2);
  assert.equal(loads[0].meta.file, 'segoeui.ttf');
  assert.equal(loads[0].meta.faceIndex, 0);
  assert.equal(loads[0].meta.family, 'Segoe UI');
  assert.equal(loads[1].meta.file, 'msyh.ttc');
  assert.equal(loads[1].meta.faceIndex, 1);
  assert.equal(loads[1].meta.family, 'Microsoft YaHei UI');

  const latin = stack.forCodePoint(value, {}, 0x41);
  assert.equal(latin, chain[0]);
  assert.equal(loads.length, 2);

  assert.equal(stack.forCodePoint(value, {}, 0x1F600), null);
  assert.equal(loads.length, 3);
  assert.equal(loads[2].meta.file, 'arial.ttf');

  assert.equal(stack.hasCodePoint(chain[1], 0x4E2D), true);
  assert.equal(stack.hasCodePoint(chain[0], 0x4E2D), false);
  assert.equal(loads.length, 3);
});

test('forCodePoint respects weight and style when choosing the covering face', () => {
  const regularFont = fontFormat4({ 0x41: 1 });
  const boldFont = fontFormat4({ 0x41: 1, 0x4E2D: 5 });
  const italicFont = fontFormat4({ 0x41: 1 });
  const regular = { family: 'Weighted', weight: 400, style: 'normal', file: 'regular.ttf' };
  const bold = { family: 'Weighted', weight: 700, style: 'normal', file: 'bold.ttf' };
  const italic = { family: 'Weighted', weight: 400, style: 'italic', file: 'italic.ttf' };
  const files = { 'regular.ttf': regularFont, 'bold.ttf': boldFont, 'italic.ttf': italicFont };
  const stack = createFontStack({ faces: [regular, bold, italic], loadFontBytes: (face) => files[face.file] });
  assert.equal(stack.forCodePoint('Weighted', { weight: 700 }, 0x4E2D), bold);
  assert.equal(stack.forCodePoint('Weighted', { weight: 400 }, 0x4E2D), null);
  assert.equal(stack.forCodePoint('Weighted', { weight: 400, style: 'italic' }, 0x41), italic);
  assert.equal(stack.forCodePoint('Weighted', { weight: 700, style: 'italic' }, 0x4E2D), null);
});

test('hasCodePoint and forCodePoint support asynchronous loadFontBytes', async () => {
  const { catalog, files } = makeCoverageFixture();
  let calls = 0;
  const stack = createFontStack({
    catalog,
    loadFontBytes: (face) => {
      calls += 1;
      return Promise.resolve().then(() => files[face.file]);
    },
  });
  const value = '"Segoe UI", "Microsoft YaHei UI", sans-serif';
  const pending = stack.forCodePoint(value, {}, 0x4E2D);
  assert.equal(isThenable(pending), true);
  const found = await pending;
  assert.equal(found.family, 'Microsoft YaHei UI');
  assert.equal(found.faceIndex, 1);
  assert.equal(calls, 2);

  const chain = stack.resolveChain(value);
  const arialPending = stack.hasCodePoint(chain[2], 0x42);
  assert.equal(isThenable(arialPending), true);
  assert.equal(await arialPending, false);
  assert.equal(calls, 3);
  const hasPending = stack.hasCodePoint(chain[0], 0x4E2D);
  assert.equal(typeof hasPending, 'boolean');
  assert.equal(hasPending, false);
  assert.equal(calls, 3);
});

test('asynchronous cmapDetector results propagate through hasCodePoint and forCodePoint', async () => {
  const latinFace = { family: 'Latin', bytes: new Uint8Array([1]) };
  const cjkFace = { family: 'CJK', bytes: new Uint8Array([2]) };
  const stack = createFontStack({
    faces: [latinFace, cjkFace],
    cmapDetector: async (bytes, cp, face) => face.family === 'CJK' && cp === 0x4E2D,
  });
  const pending = stack.forCodePoint('Latin, CJK', {}, 0x4E2D);
  assert.equal(isThenable(pending), true);
  assert.equal(await pending, cjkFace);
  const hasPending = stack.hasCodePoint(latinFace, 0x4E2D);
  assert.equal(isThenable(hasPending), true);
  assert.equal(await hasPending, false);
  assert.equal(await stack.hasCodePoint(cjkFace, 0x4E2D), true);
});

test('hasCodePoint throws CMAP_UNAVAILABLE when no bytes or loader are available', () => {
  const stack = createFontStack();
  const face = stack.resolveChain('Arial')[0];
  assertStackError(() => stack.hasCodePoint(face, 0x41), FONT_STACK_ERROR.CMAP_UNAVAILABLE);
  assertStackError(() => stack.forCodePoint('Arial', {}, 0x41), FONT_STACK_ERROR.CMAP_UNAVAILABLE);
  const custom = createFontStack({ faces: [{ family: 'NoBytes', bytes: null, file: 'no.ttf' }] });
  assertStackError(() => custom.hasCodePoint(custom.faces[0], 0x41), FONT_STACK_ERROR.CMAP_UNAVAILABLE);
  assert.equal(typeof custom.hasCodePoint, 'function');
});

test('loadFontBytes failures are wrapped as structured FONT_LOAD_FAILED errors', async () => {
  const bytes = fontFormat4({ 0x41: 1 });
  const original = new Error('route 404');
  let attempts = 0;
  const stack = createFontStack({
    faces: [{ family: 'L', file: 'l.ttf' }],
    loadFontBytes: () => {
      attempts += 1;
      if (attempts === 1) throw original;
      return bytes;
    },
  });
  assert.throws(() => stack.hasCodePoint(stack.faces[0], 0x41), (err) => {
    assert.ok(err instanceof FontStackError);
    assert.equal(err.code, FONT_STACK_ERROR.FONT_LOAD_FAILED);
    assert.equal(err.cause, original);
    assert.equal(err.details.file, 'l.ttf');
    assert.equal(err.details.family, 'L');
    return true;
  });
  assert.equal(stack.hasCodePoint(stack.faces[0], 0x41), true);
  assert.equal(attempts, 2);

  const asyncError = new Error('timeout');
  let asyncAttempts = 0;
  const asyncStack = createFontStack({
    faces: [{ family: 'A', file: 'a.ttf' }],
    loadFontBytes: () => {
      asyncAttempts += 1;
      return asyncAttempts === 1 ? Promise.reject(asyncError) : Promise.resolve(bytes);
    },
  });
  const rejected = asyncStack.hasCodePoint(asyncStack.faces[0], 0x41);
  assert.equal(isThenable(rejected), true);
  await assert.rejects(rejected, (err) => {
    assert.ok(err instanceof FontStackError);
    assert.equal(err.code, FONT_STACK_ERROR.FONT_LOAD_FAILED);
    assert.equal(err.cause, asyncError);
    return true;
  });
  assert.equal(await asyncStack.hasCodePoint(asyncStack.faces[0], 0x41), true);
  assert.equal(asyncAttempts, 2);
});

test('loadFontBytes invalid return values fail with INVALID_FONT_BYTES', async () => {
  const badSync = createFontStack({
    faces: [{ family: 'B', file: 'b.ttf' }],
    loadFontBytes: () => 'not-bytes',
  });
  assertStackError(() => badSync.hasCodePoint(badSync.faces[0], 0x41), FONT_STACK_ERROR.INVALID_FONT_BYTES);

  const badAsync = createFontStack({
    faces: [{ family: 'B', file: 'b.ttf' }],
    loadFontBytes: async () => 123,
  });
  await assert.rejects(badAsync.hasCodePoint(badAsync.faces[0], 0x41), (err) => {
    assert.ok(err instanceof FontStackError);
    assert.equal(err.code, FONT_STACK_ERROR.INVALID_FONT_BYTES);
    return true;
  });

  const stack = createFontStack({ faces: [] });
  assertStackError(
    () => stack.hasCodePoint({ family: 'Bad', bytes: 'nope' }, 0x41),
    FONT_STACK_ERROR.INVALID_FONT_BYTES,
  );
  assertStackError(
    () => stack.hasCodePoint({ family: 'Empty', bytes: new Uint8Array(0) }, 0x41),
    FONT_STACK_ERROR.INVALID_FONT_BYTES,
  );
});

test('hasCodePoint and forCodePoint validate faces and code points', () => {
  const font = fontFormat4({ 0x41: 1 });
  const face = { family: 'F', bytes: font };
  const stack = createFontStack({ faces: [face] });
  for (const badFace of [null, undefined, [], 'F', 42]) {
    assertStackError(() => stack.hasCodePoint(badFace, 0x41), FONT_STACK_ERROR.INVALID_FACE);
  }
  const badCodePoints = [-1, 0x110000, 1.5, NaN, Infinity, '0x41', null, undefined, 0xD800, 0xDFFF];
  for (const cp of badCodePoints) {
    assertStackError(() => stack.hasCodePoint(face, cp), FONT_STACK_ERROR.INVALID_CODE_POINT, String(cp));
    assertStackError(() => stack.forCodePoint('F', {}, cp), FONT_STACK_ERROR.INVALID_CODE_POINT, String(cp));
  }
  assert.equal(stack.hasCodePoint(face, 0), false);
  assert.equal(stack.hasCodePoint(face, 0x10FFFF), false);

  const boundaryDetector = createFontStack({
    faces: [face],
    cmapDetector: (bytes, cp) => cp === 0 || cp === 0x10FFFF,
  });
  assert.equal(boundaryDetector.hasCodePoint(face, 0), true);
  assert.equal(boundaryDetector.hasCodePoint(face, 0x10FFFF), true);
  assert.equal(boundaryDetector.hasCodePoint(face, 1), false);
  assert.equal(boundaryDetector.forCodePoint('F', {}, 0x10FFFF), face);
  assert.equal(boundaryDetector.forCodePoint('F', {}, 1), null);
});

test('forCodePoint returns null for an empty chain and respects first-match order', () => {
  const bothFont = fontFormat4({ 0x41: 1 });
  const first = { family: 'First', bytes: bothFont };
  const second = { family: 'Second', bytes: bothFont };
  const stack = createFontStack({ faces: [first, second] });
  assert.equal(stack.forCodePoint('First, Second', {}, 0x41), first);
  assert.equal(stack.forCodePoint('Second, First', {}, 0x41), second);
  assert.equal(stack.forCodePoint('Unknown', {}, 0x41), null);
  assert.equal(stack.forCodePoint([], {}, 0x41), null);
});

test('fontHasCodePoint exposed through stack detects the same coverage as the standalone reader', () => {
  const font = fontFormat4({ 0x41: 1 });
  const face = { family: 'S', bytes: font };
  const stack = createFontStack({ faces: [face] });
  assert.equal(stack.hasCodePoint(face, 0x41), fontHasCodePoint(font, 0x41));
  assert.equal(stack.hasCodePoint(face, 0x42), fontHasCodePoint(font, 0x42));
});
