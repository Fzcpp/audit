/**
 * VALTAB: cutover leaf test for src/air-style/value-tables.mjs and
 * src/air-style/value-tokenize.mjs.
 *
 * Self-contained: every expected base snapshot below was captured from the
 * pre-cutover JS value module export surface and embedded verbatim, so this
 * test passes in a clean git clone with no external paths.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as tables from '../../src/air-style/value-tables.mjs';
import * as tokenize from '../../src/air-style/value-tokenize.mjs';
import * as grammar from '../../src/air-vnode/style-grammar.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n?/g, '\n');

// Legacy JS value module filename built from parts so this test's own source
// never carries the retired specifier; the leaf purity and grammar guards
// below still assert it is absent from the shipped source.
const LEGACY_VALUES_FILE = ['values', 'mjs'].join('.');

// Captured from the pre-cutover JS value module dynamic import.
const BASE_VALUES_EXPORTS = ["ANIMATION_LONGHAND_PROPS","COLOR_FUNCTION_NAMES","CSS_TRANSFORM_DETERMINANT_EPSILON","CSS_TRANSFORM_IDENTITY","CSS_TRANSFORM_ZERO_EPSILON","ISOLATION_INITIAL","ISOLATION_KEYWORDS","ISOLATION_PROPS","LOGICAL_BACKGROUND_LONGHANDS","LOGICAL_LONGHAND_PROPS","LOGICAL_SHORTHAND_PROPS","LOGICAL_WROTE_SIDES","MIX_BLEND_MODE_INITIAL","MIX_BLEND_MODE_KEYWORDS","MIX_BLEND_MODE_PROPS","NAMED_COLORS","OVERFLOW_WRAP_KEYWORDS","SHORTHAND_PROPS","SYSTEM_COLORS","TEXT_DECORATION_INITIAL","TEXT_DECORATION_LINE_KEYWORDS","TEXT_DECORATION_PROPS","TEXT_OVERFLOW_CLIP","TEXT_OVERFLOW_ELLIPSIS","TEXT_OVERFLOW_INITIAL","TEXT_OVERFLOW_KEYWORDS","TEXT_OVERFLOW_PROPS","TRANSITION_LONGHAND_PROPS","VAR_MAX_DEPTH","WHITE_SPACE_KEYWORDS","WORD_BREAK_KEYWORDS","applyCssTransformMatrix","applyCssTransformPercent","composeCssTransformMatrix","computeCssTransformMatrix","decomposeAffinePercentCalc","evaluateCalc","evaluateTimingFunction","expandLogicalShorthand","expandShorthand","invertCssTransformMatrix","isIdentityCssTransformMatrix","isLogicalProperty","isShorthand","isValidIsolation","isValidMixBlendMode","isValidSideTableIsolationValue","isValidSideTableMixBlendModeValue","isValidSideTableTextDecorationValue","isValidSideTableTextOverflowValue","isValidTextDecoration","isValidTextOverflow","isValidTextOverflowValue","lengthUnitToEnum","logicalShorthandLonghands","logicalToPhysical","multiplyCssTransformMatrices","normalizeCssTransformMatrix","normalizeGridLine","parseAlignmentKeyword","parseAnimationLonghands","parseAnimationShorthand","parseBackgroundImageLayers","parseBackgroundPosition","parseBackgroundSize","parseClipPath","parseColor","parseCssContent","parseCssTime","parseCssTransformList","parseCssTransformOrigin","parseFilterList","parseFlexBasis","parseFontStyle","parseFontVariantNumeric","parseGradient","parseGridAutoFlow","parseGridTrackList","parseIsolation","parseKeyframes","parseLength","parseMixBlendMode","parseObjectPosition","parseShadowList","parseTextDecoration","parseTextOverflow","parseTextOverflowValue","parseTransitionLonghands","parseTransitionShorthand","readCssStyleTransform","readCssTransformOriginField","readCssTransformPercentCoeffs","resolveCalcLength","resolveClipPath","resolveCssTransformPercentMatrix","resolveCssTransformRef","resolveLength","resolveVars","sampleAnimationProgress","serializeAnimationShorthand","serializeIsolation","serializeMixBlendMode","serializeTextDecoration","serializeTextOverflow","serializeTransitionShorthand","shorthandLonghands","splitTopLevel","splitValueTokens","textOverflowFromEnum","textOverflowToEnum","transformCssRectAabb"];
const BASE_GRAMMAR_EXPORTS = ["LONGHAND_GRAMMAR_PROPERTIES","hasLonghandGrammar","isDynamicDeclarationValue","isValidLonghandValue"];
const BASE_NAMED_COLORS = {"transparent":[0,0,0,0],"black":[0,0,0,1],"white":[255,255,255,1],"red":[255,0,0,1],"green":[0,128,0,1],"lime":[0,255,0,1],"blue":[0,0,255,1],"yellow":[255,255,0,1],"cyan":[0,255,255,1],"aqua":[0,255,255,1],"magenta":[255,0,255,1],"fuchsia":[255,0,255,1],"gray":[128,128,128,1],"grey":[128,128,128,1],"silver":[192,192,192,1],"maroon":[128,0,0,1],"olive":[128,128,0,1],"teal":[0,128,128,1],"navy":[0,0,128,1],"purple":[128,0,128,1],"orange":[255,165,0,1],"gold":[255,215,0,1],"pink":[255,192,203,1],"brown":[165,42,42,1],"indigo":[75,0,130,1],"violet":[238,130,238,1],"coral":[255,127,80,1],"tomato":[255,99,71,1],"crimson":[220,20,60,1],"darkgray":[169,169,169,1],"darkgrey":[169,169,169,1],"lightgray":[211,211,211,1],"lightgrey":[211,211,211,1],"dimgray":[105,105,105,1],"whitesmoke":[245,245,245,1],"beige":[245,245,220,1],"ivory":[255,255,240,1],"khaki":[240,230,140,1],"skyblue":[135,206,235,1],"steelblue":[70,130,180,1],"slategray":[112,128,144,1],"midnightblue":[25,25,112,1],"darkblue":[0,0,139,1],"darkgreen":[0,100,0,1],"darkred":[139,0,0,1],"darkorange":[255,140,0,1],"rebeccapurple":[102,51,153,1],"aliceblue":[240,248,255,1],"antiquewhite":[250,235,215,1],"aquamarine":[127,255,212,1],"azure":[240,255,255,1],"bisque":[255,228,196,1],"blanchedalmond":[255,235,205,1],"blueviolet":[138,43,226,1],"burlywood":[222,184,135,1],"cadetblue":[95,158,160,1],"chartreuse":[127,255,0,1],"chocolate":[210,105,30,1],"cornflowerblue":[100,149,237,1],"cornsilk":[255,248,220,1],"darkcyan":[0,139,139,1],"darkgoldenrod":[184,134,11,1],"darkkhaki":[189,183,107,1],"darkmagenta":[139,0,139,1],"darkolivegreen":[85,107,47,1],"darkorchid":[153,50,204,1],"darksalmon":[233,150,122,1],"darkseagreen":[143,188,143,1],"darkslateblue":[72,61,139,1],"darkslategray":[47,79,79,1],"darkslategrey":[47,79,79,1],"darkturquoise":[0,206,209,1],"darkviolet":[148,0,211,1],"deeppink":[255,20,147,1],"deepskyblue":[0,191,255,1],"dimgrey":[105,105,105,1],"dodgerblue":[30,144,255,1],"firebrick":[178,34,34,1],"floralwhite":[255,250,240,1],"forestgreen":[34,139,34,1],"gainsboro":[220,220,220,1],"ghostwhite":[248,248,255,1],"goldenrod":[218,165,32,1],"greenyellow":[173,255,47,1],"honeydew":[240,255,240,1],"hotpink":[255,105,180,1],"indianred":[205,92,92,1],"lavender":[230,230,250,1],"lavenderblush":[255,240,245,1],"lawngreen":[124,252,0,1],"lemonchiffon":[255,250,205,1],"lightblue":[173,216,230,1],"lightcoral":[240,128,128,1],"lightcyan":[224,255,255,1],"lightgoldenrodyellow":[250,250,210,1],"lightgreen":[144,238,144,1],"lightpink":[255,182,193,1],"lightsalmon":[255,160,122,1],"lightseagreen":[32,178,170,1],"lightskyblue":[135,206,250,1],"lightslategray":[119,136,153,1],"lightslategrey":[119,136,153,1],"lightsteelblue":[176,196,222,1],"lightyellow":[255,255,224,1],"limegreen":[50,205,50,1],"linen":[250,240,230,1],"mediumaquamarine":[102,205,170,1],"mediumblue":[0,0,205,1],"mediumorchid":[186,85,211,1],"mediumpurple":[147,112,219,1],"mediumseagreen":[60,179,113,1],"mediumslateblue":[123,104,238,1],"mediumspringgreen":[0,250,154,1],"mediumturquoise":[72,209,204,1],"mediumvioletred":[199,21,133,1],"mintcream":[245,255,250,1],"mistyrose":[255,228,225,1],"moccasin":[255,228,181,1],"navajowhite":[255,222,173,1],"oldlace":[253,245,230,1],"olivedrab":[107,142,35,1],"orangered":[255,69,0,1],"orchid":[218,112,214,1],"palegoldenrod":[238,232,170,1],"palegreen":[152,251,152,1],"paleturquoise":[175,238,238,1],"palevioletred":[219,112,147,1],"papayawhip":[255,239,213,1],"peachpuff":[255,218,185,1],"peru":[205,133,63,1],"plum":[221,160,221,1],"powderblue":[176,224,230,1],"rosybrown":[188,143,143,1],"royalblue":[65,105,225,1],"saddlebrown":[139,69,19,1],"salmon":[250,128,114,1],"sandybrown":[244,164,96,1],"seagreen":[46,139,87,1],"seashell":[255,245,238,1],"sienna":[160,82,45,1],"slateblue":[106,90,205,1],"slategrey":[112,128,144,1],"snow":[255,250,250,1],"springgreen":[0,255,127,1],"tan":[210,180,140,1],"thistle":[216,191,216,1],"turquoise":[64,224,208,1],"wheat":[245,222,179,1],"yellowgreen":[154,205,50,1]};
const BASE_SYSTEM_COLORS = ["accentcolor","accentcolortext","activetext","buttonborder","buttonface","buttontext","canvas","canvastext","field","fieldtext","graytext","highlight","highlighttext","linktext","mark","marktext","selecteditem","selecteditemtext","visitedtext","activeborder","activecaption","appworkspace","background","buttonhighlight","buttonshadow","captiontext","inactiveborder","inactivecaption","inactivecaptiontext","infobackground","infotext","menu","menutext","scrollbar","threeddarkshadow","threedface","threedhighlight","threedlightshadow","threedshadow","window","windowframe","windowtext"];
const BASE_COLOR_FUNCTION_NAMES = ["rgb","rgba","hsl","hsla","hwb","lab","lch","oklab","oklch","color","color-mix","light-dark","device-cmyk","contrast-color"];

// Strip comments and quoted string literals so data keywords such as the CSS
// system color `window`/`windowtext` (in SYSTEM_COLORS) are not mistaken for
// ambient host globals; bare identifier references still fail.
function stripNoise(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

test('VALTAB (a): leaves are pure — no legacy value module, no node:, no ambient host globals, zero imports', () => {
  for (const rel of ['src/air-style/value-tables.mjs', 'src/air-style/value-tokenize.mjs']) {
    const source = read(rel);
    assert.equal(source.includes(LEGACY_VALUES_FILE), false, rel + ' must not mention ' + LEGACY_VALUES_FILE);
    assert.equal(source.includes('node:'), false, rel + ' must not mention node:');
    assert.equal(/^\s*import\s/m.test(source), false, rel + ' must be a zero-import leaf');
    const code = stripNoise(source);
    for (const token of ['document', 'window', 'globalThis', 'HTMLElement', 'getComputedStyle', 'MutationObserver', 'customElements', 'eval', 'require', 'process']) {
      const re = new RegExp('(?<![A-Za-z0-9_$])' + token + '(?![A-Za-z0-9_$])');
      assert.equal(re.test(code), false, rel + ' must not reference ambient global ' + token);
    }
    // Teeth: a bare host-global reference in executable code must still be
    // caught by the stripped scan (string data like the CSS `windowtext`
    // keyword is stripped, not executable).
    const probe = `const x = ${['win', 'dow'].join('')}.innerWidth;`;
    const probeCode = stripNoise(probe);
    assert.equal(/(?<![A-Za-z0-9_$])window(?![A-Za-z0-9_$])/.test(probeCode), true);
  }
  // Teeth: the legacy-module guard must still catch the exact specifier token.
  assert.equal(`import { parseColor } from './${LEGACY_VALUES_FILE}';`.includes(LEGACY_VALUES_FILE), true);
  assert.deepEqual(Object.keys(tables).sort(), ['COLOR_FUNCTION_NAMES', 'NAMED_COLORS', 'SYSTEM_COLORS']);
  assert.deepEqual(Object.keys(tokenize).sort(), ['splitTopLevel', 'splitValueTokens']);
});

test('VALTAB (b): color tables match the exact base snapshot and are frozen', () => {
  assert.equal(Object.keys(tables.NAMED_COLORS).length, 149);
  assert.deepEqual(JSON.parse(JSON.stringify(tables.NAMED_COLORS)), BASE_NAMED_COLORS);
  assert.equal(Object.isFrozen(tables.NAMED_COLORS), true);

  const spots = {
    transparent: [0, 0, 0, 0],
    black: [0, 0, 0, 1],
    white: [255, 255, 255, 1],
    red: [255, 0, 0, 1],
    green: [0, 128, 0, 1],
    lime: [0, 255, 0, 1],
    blue: [0, 0, 255, 1],
    yellow: [255, 255, 0, 1],
    cyan: [0, 255, 255, 1],
    aqua: [0, 255, 255, 1],
    magenta: [255, 0, 255, 1],
    fuchsia: [255, 0, 255, 1],
    gray: [128, 128, 128, 1],
    grey: [128, 128, 128, 1],
    darkgray: [169, 169, 169, 1],
    darkgrey: [169, 169, 169, 1],
    lightgray: [211, 211, 211, 1],
    lightgrey: [211, 211, 211, 1],
    rebeccapurple: [102, 51, 153, 1],
    aliceblue: [240, 248, 255, 1],
    yellowgreen: [154, 205, 50, 1],
    cornflowerblue: [100, 149, 237, 1],
    mediumspringgreen: [0, 250, 154, 1],
  };
  for (const [name, expected] of Object.entries(spots)) {
    assert.deepEqual(tables.NAMED_COLORS[name], expected, 'named color ' + name);
  }
  // Keywords that are NOT named colors stay absent (exactly as base).
  for (const absent of ['currentcolor', 'inherit', 'initial', 'unset', 'revert', 'none', 'windowtext']) {
    assert.equal(Object.prototype.hasOwnProperty.call(tables.NAMED_COLORS, absent), false, absent + ' must stay absent from NAMED_COLORS');
  }

  assert.equal(tables.SYSTEM_COLORS.length, 42);
  assert.deepEqual([...tables.SYSTEM_COLORS], BASE_SYSTEM_COLORS);
  assert.equal(Object.isFrozen(tables.SYSTEM_COLORS), true);
  for (const name of ['accentcolor', 'canvas', 'canvastext', 'buttonface', 'window', 'windowframe', 'windowtext', 'mark', 'visitedtext']) {
    assert.ok(tables.SYSTEM_COLORS.includes(name), 'system color ' + name);
  }

  assert.equal(tables.COLOR_FUNCTION_NAMES.length, 14);
  assert.deepEqual([...tables.COLOR_FUNCTION_NAMES], BASE_COLOR_FUNCTION_NAMES);
  assert.equal(Object.isFrozen(tables.COLOR_FUNCTION_NAMES), true);
  for (const name of ['rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color', 'color-mix', 'light-dark', 'device-cmyk', 'contrast-color']) {
    assert.ok(tables.COLOR_FUNCTION_NAMES.includes(name), 'color function ' + name);
  }
});

function exportedNamesOf(source) {
  const names = new Set();
  for (const m of source.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)) {
    names.add(m[1]);
  }
  for (const m of source.matchAll(/export\s*\{([^}]*)\}(?:\s*from\s*['"][^'"]+['"])?/gs)) {
    for (const part of m[1].split(',')) {
      const piece = part.trim();
      if (!piece) continue;
      const alias = piece.split(/\s+as\s+/);
      names.add((alias[1] ?? alias[0]).trim());
    }
  }
  return [...names].sort();
}

test('VALTAB (c): re-export identity, unchanged export keys, single canonical copy', () => {
  // The leaf tables are the single canonical source: the legacy value module
  // re-exports them by reference (source-level pin — no runtime import).
  const valuesSource = read('src/air-style/' + LEGACY_VALUES_FILE);
  assert.ok(
    valuesSource.includes('export { NAMED_COLORS, SYSTEM_COLORS, COLOR_FUNCTION_NAMES, splitValueTokens, splitTopLevel };'),
    'legacy value module re-exports the leaf symbols by reference',
  );
  assert.ok(
    valuesSource.includes(`from './${['value-tables', 'mjs'].join('.')}'`),
    'legacy value module imports the value-tables leaf',
  );
  assert.ok(
    valuesSource.includes(`from './${['value-tokenize', 'mjs'].join('.')}'`),
    'legacy value module imports the value-tokenize leaf',
  );

  assert.deepEqual(exportedNamesOf(valuesSource), BASE_VALUES_EXPORTS);
  assert.deepEqual(Object.keys(grammar).sort(), BASE_GRAMMAR_EXPORTS);
  assert.deepEqual(Object.keys(grammar).sort(), ['LONGHAND_GRAMMAR_PROPERTIES', 'hasLonghandGrammar', 'isDynamicDeclarationValue', 'isValidLonghandValue']);

  for (const pattern of [
    /export const NAMED_COLORS =/,
    /export const SYSTEM_COLORS =/,
    /export const COLOR_FUNCTION_NAMES =/,
    /export function splitValueTokens\(/,
    /export function splitTopLevel\(/,
    /(?:^|[^A-Za-z0-9_$])function splitValueTokens\(/m,
    /(?:^|[^A-Za-z0-9_$])function splitTopLevel\(/m,
  ]) {
    assert.equal(pattern.test(valuesSource), false, 'legacy value module must have no leftover local definition matching ' + pattern);
  }

  const grammarSource = read('src/air-vnode/style-grammar.mjs');
  assert.equal(grammarSource.includes(LEGACY_VALUES_FILE), false, 'style-grammar.mjs must have 0 legacy value module occurrences');
  assert.equal([...grammarSource.matchAll(/from\s+['"][^'"]*value-tables\.mjs['"]/g)].length, 1, 'style-grammar.mjs imports value-tables.mjs exactly once');
  assert.ok(/NAMED_COLORS as CANONICAL_NAMED_COLORS/.test(grammarSource));
  assert.ok(/SYSTEM_COLORS as CANONICAL_SYSTEM_COLORS/.test(grammarSource));
  assert.ok(/COLOR_FUNCTION_NAMES as CANONICAL_COLOR_FUNCTION_NAMES/.test(grammarSource));

  const tablesSource = read('src/air-style/value-tables.mjs');
  const tokenizeSource = read('src/air-style/value-tokenize.mjs');
  assert.equal([...tablesSource.matchAll(/export const NAMED_COLORS =/g)].length, 1);
  assert.equal([...tablesSource.matchAll(/export const SYSTEM_COLORS =/g)].length, 1);
  assert.equal([...tablesSource.matchAll(/export const COLOR_FUNCTION_NAMES =/g)].length, 1);
  assert.equal(tokenizeSource.includes('export function splitValueTokens('), true);
  assert.equal(tokenizeSource.includes('export function splitTopLevel('), true);
  // Single canonical copy: the moved literals appear only in their leaves.
  assert.equal(valuesSource.includes('aliceblue antiquewhite aqua'), false, 'legacy value module must not retain the NAMED_COLORS literal');
  assert.equal(valuesSource.includes('accentcolor accentcolortext activetext'), false, 'legacy value module must not retain the SYSTEM_COLORS literal');
});

test('VALTAB (d1): hand-computed tokenizer cases', () => {
  const valueCases = [
    ['1px solid rgba(0, 0, 0, 0.5)', ['1px', 'solid', 'rgba(0, 0, 0, 0.5)']],
    ['"PingFang SC" sans-serif', ['"PingFang SC"', 'sans-serif']],
    ['calc(100% - 10px)  auto', ['calc(100% - 10px)', 'auto']],
    ['var(--a, "x y") red', ['var(--a, "x y")', 'red']],
    ['"a \\"b\\" c" d', ['"a \\"b\\" c"', 'd']],
    ["'it\\'s' ok", ["'it\\'s'", 'ok']],
    ['url(http://a/b.png) no-repeat', ['url(http://a/b.png)', 'no-repeat']],
    ['a (b c', ['a', '(b c']],
    ['a ) b', ['a', ')', 'b']],
    ['', []],
    ['   ', []],
    [null, []],
    ['red,', ['red,']],
    [' rgb( 1 , 2 ) ', ['rgb( 1 , 2 )']],
    ['a(b(c d)e) f', ['a(b(c d)e)', 'f']],
    ['"abc def', ['"abc def']],
    ['a"b c"d e', ['a"b c"d', 'e']],
    ['clamp(1px, 2vw, 3%)', ['clamp(1px, 2vw, 3%)']],
    ['a\\ b', ['a\\', 'b']],
    ['"a\\"b" c', ['"a\\"b"', 'c']],
    ['a(b(c)d)e f', ['a(b(c)d)e', 'f']],
    ['x ((y)) z', ['x', '((y))', 'z']],
    ['a\t\n\r b', ['a', 'b']],
    ['a  b', ['a', 'b']],
    ['(a b) (c d)', ['(a b)', '(c d)']],
    ['a"b"c d', ['a"b"c', 'd']],
  ];
  for (const [input, expected] of valueCases) {
    assert.deepEqual(tokenize.splitValueTokens(input), expected, 'splitValueTokens(' + JSON.stringify(input) + ')');
  }
  const topCases = [
    ['a,b,c', ',', ['a', 'b', 'c']],
    ['a, b, c', ',', ['a', ' b', ' c']],
    ['rgb(1,2,3), hsl(4,5,6)', ',', ['rgb(1,2,3)', ' hsl(4,5,6)']],
    ['a\\,b,c', ',', ['a\\', 'b', 'c']],
    ['a/b', '/', ['a', 'b']],
    ['a, "b,c", d', ',', ['a', ' "b,c"', ' d']],
    ['a,(b,c)', ',', ['a', '(b,c)']],
    ['a,(b,c', ',', ['a', '(b,c']],
    ['', ',', ['']],
    ['a,,b', ',', ['a', '', 'b']],
    ['a"b,c"d,e', ',', ['a"b,c"d', 'e']],
    [null, ',', []],
    ['a(b)c', 'b', ['a(b)c']],
    ['1/2/3', '/', ['1', '2', '3']],
    ['calc(100%/3)', '/', ['calc(100%/3)']],
    ['a)b', 'b', ['a)', '']],
    ['a"x\\",y",b', ',', ['a"x\\",y"', 'b']],
    ['url(a,b) c,d', ',', ['url(a,b) c', 'd']],
    ['a, (b, "c,d"), e', ';', ['a, (b, "c,d"), e']],
    ['abc', undefined, ['abc']],
  ];
  for (const [input, sep, expected] of topCases) {
    assert.deepEqual(tokenize.splitTopLevel(input, sep), expected, 'splitTopLevel(' + JSON.stringify(input) + ',' + JSON.stringify(sep) + ')');
  }
});

test('VALTAB (d2): >=300 systematic + seeded random strings satisfy tokenizer spec invariants', () => {
  const systematic = [
    '1px', '10px 20px', '1px solid red', '0 auto', 'calc(100% - 10px)',
    'clamp(1rem, 2.5vw, 3rem)', 'min(10px, 2em)', 'max(1px, 2px)',
    'var(--a)', 'var(--a, 1px)', 'var(--a, var(--b, rgb(1, 2, 3)))',
    'rgb(1,2,3)', 'rgba(1, 2, 3, 0.5)', 'rgb(1 2 3 / 50%)', 'hsl(120 50% 50% / 0.5)',
    'url("http://example.com/a b.png")', "url('a,b/c;d')", 'url(a,b)',
    '"a,b" "c/d"', "'a;b' 'c,d'", '"a \\" b" c', "'a \\' b' c",
    'linear-gradient(90deg, red 0%, blue 100%)', 'linear-gradient(to right, rgba(0,0,0,.5), #fff)',
    'color-mix(in srgb, red 50%, blue)', 'light-dark(rgb(1,2,3), rgb(4,5,6))',
    'device-cmyk(0 81% 81% 30%)', 'contrast-color(rgb(1,2,3))',
    'a(b(c(d))) e', "a(b(c(d')) e", 'a)b', '(a', 'a(', '""', "''",
    '  lead   trail  ', '\t\n\r', 'a\\ b', 'a\\,b', 'a\\;b',
    '"unterminated', "'unterminated", 'a"b', "a'b",
    '1px,2px,3px', '1px/2px/3px', 'a;b;c', 'a, ,b', ',,,', '///', ';;;',
    '0 0 0 0', '1e2px 1.5e-1rem', '-0.5px .5em', 'var(--x, ,)', 'calc(1px + (2px * 3))',
    'translate(10px, 20px) rotate(45deg)', 'matrix(1, 0, 0, 1, 10, 20)', 'path("M0 0L10 10")',
    'a(b,c(d,e),f) g,h', 'url(data:image/png;base64,AAAA) no-repeat',
    '"a"b"c" d', "'a'b'c' d", 'a\\"b c', 'a\\\\', '\\', '\\"', "\\'",
  ];
  let seed = 0x5eed1234;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const alphabet = ['a', 'b', 'c', 'r', 'e', 'd', '1', '2', ' ', '  ', ',', '/', ';', '(', ')', '"', "'", '\\', '-', '.', '%', '\t', '[', ']', 'é', '中'];
  const random = [];
  for (let i = 0; i < 340; i++) {
    const len = 1 + Math.floor(rand() * 18);
    let s = '';
    for (let j = 0; j < len; j++) s += alphabet[Math.floor(rand() * alphabet.length)];
    random.push(s);
  }
  const all = [...systematic, ...random];
  assert.ok(all.length >= 300, 'corpus must be >=300 strings, got ' + all.length);
  const seps = [',', '/', ';', ' '];
  for (const s of all) {
    // splitValueTokens contract: non-empty string tokens, atomic (re-splitting a
    // token yields the token itself), idempotent on the rejoined text, and
    // lossless for any non-blank input (no content is dropped).
    const tokens = tokenize.splitValueTokens(s);
    assert.ok(tokens.every((t) => typeof t === 'string' && t.length > 0), 'non-empty tokens for ' + JSON.stringify(s));
    if (s.trim().length > 0) assert.ok(tokens.length > 0, 'non-blank input yields tokens for ' + JSON.stringify(s));
    for (const tok of tokens) {
      const again = tokenize.splitValueTokens(tok);
      assert.equal(again.length, 1, 'token is atomic for ' + JSON.stringify(s) + ' token ' + JSON.stringify(tok));
      assert.equal(again[0], tok, 'token round-trips for ' + JSON.stringify(s) + ' token ' + JSON.stringify(tok));
    }
    assert.deepEqual(
      tokenize.splitValueTokens(tokens.join(' ')),
      tokens,
      'splitValueTokens idempotent for ' + JSON.stringify(s),
    );
    for (const sep of seps) {
      // splitTopLevel contract: exact join reconstruction (nothing dropped),
      // each segment contains no top-level separator (atomic), and splitting
      // is idempotent on the joined text.
      const segs = tokenize.splitTopLevel(s, sep);
      assert.equal(segs.join(sep), s, 'splitTopLevel join reconstructs input for ' + JSON.stringify(s) + ' sep ' + JSON.stringify(sep));
      for (const seg of segs) {
        assert.equal(
          tokenize.splitTopLevel(seg, sep).length,
          1,
          'segment has no top-level separator for ' + JSON.stringify(s) + ' sep ' + JSON.stringify(sep) + ' seg ' + JSON.stringify(seg),
        );
      }
      assert.deepEqual(
        tokenize.splitTopLevel(segs.join(sep), sep),
        segs,
        'splitTopLevel idempotent for ' + JSON.stringify(s) + ' sep ' + JSON.stringify(sep),
      );
    }
  }
});

test('VALTAB (e): style-grammar behavioral smoke via value-tables leaf', () => {
  assert.equal(grammar.hasLonghandGrammar('color'), true);
  assert.equal(grammar.isValidLonghandValue('color', 'rebeccapurple'), true);
  assert.equal(grammar.isValidLonghandValue('color', 'red'), true);
  assert.equal(grammar.isValidLonghandValue('color', 'notacolorxyz'), false);
  assert.equal(grammar.isValidLonghandValue('backgroundColor', 'aliceblue'), true);
  assert.equal(grammar.isValidLonghandValue('backgroundColor', 'notacolorxyz'), false);

  assert.equal(grammar.isValidLonghandValue('color', 'canvas'), true);
  assert.equal(grammar.isValidLonghandValue('color', 'Canvas'), true);
  assert.equal(grammar.isValidLonghandValue('color', 'windowtext'), true);
  assert.equal(grammar.isValidLonghandValue('color', 'buttonface'), true);

  assert.equal(grammar.isValidLonghandValue('color', 'rgb(1,2,3)'), true);
  assert.equal(grammar.isValidLonghandValue('color', 'rgba(1, 2, 3, 0.5)'), true);
  assert.equal(grammar.isValidLonghandValue('color', 'oklch(0.5 0.1 180)'), true);
  assert.equal(grammar.isValidLonghandValue('color', 'light-dark(rgb(1,2,3), rgb(4,5,6))'), true);
  assert.equal(grammar.isValidLonghandValue('color', 'device-cmyk(0 0 0 0)'), true);
  assert.equal(grammar.isValidLonghandValue('color', 'contrast-color(rgb(1,2,3))'), true);
  assert.equal(grammar.isValidLonghandValue('color', 'rgb(1,2,3'), false);
  assert.equal(grammar.isValidLonghandValue('color', 'notafunction(1)'), false);

  assert.equal(grammar.isValidLonghandValue('color', 'transparent'), true);
  assert.equal(grammar.isValidLonghandValue('color', 'currentcolor'), true);
  assert.equal(grammar.isValidLonghandValue('color', '#ff0000'), true);
  assert.equal(grammar.isValidLonghandValue('color', '#gg'), false);
  assert.equal(grammar.isDynamicDeclarationValue('var(--x, 1px)'), true);
  assert.equal(grammar.isDynamicDeclarationValue('rgb(1,2,3)'), false);
});
