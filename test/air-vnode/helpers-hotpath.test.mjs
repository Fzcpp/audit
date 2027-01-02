import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ASCII_WHITESPACE_RE,
  SVG_NS,
  HTML_NS,
  SVG_TAG_CASE_MAP,
  SVG_ATTR_CASE_MAP,
  camelToKebab,
  kebabToCamel,
  datasetKeyToAttrKey,
  attrKeyToDatasetKey,
  toCamelStyleProp,
  toKebabStyleProp,
  validateClassToken,
  parseClassTokenList,
  parseClassList,
  classTokensMatch,
  tagUpperMatches,
  canonicalSvgTagName,
  canonicalAttrName,
  compareTreeOrder,
  isAncestorFieldsetDisabled,
  readViewportSize,
} from '../../src/air-vnode/helpers.mjs';

// 模块级共享的非 /g 正则不得带跨调用 lastIndex 状态。
const ASCII_UPPER_RE = /[A-Z]/;

function refCamelToKebab(name) {
  const s = typeof name === 'string' ? name : String(name);
  return s.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}

function refKebabToCamel(name) {
  const s = typeof name === 'string' ? name : String(name);
  return s.replace(/-([a-zA-Z])/g, (_m, c) => c.toUpperCase());
}

function refParseClassList(className) {
  const s = className == null ? '' : String(className);
  const parts = s.split(/[ \t\n\f\r]+/).filter((x) => x.length > 0);
  return Array.from(new Set(parts));
}

function makeElement(cls) {
  return { _cls: cls, classList: { contains: (tk) => cls.includes(tk) } };
}

function lcg(seed) {
  let x = seed >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 0x100000000;
  };
}

test('camelToKebab/kebabToCamel 与正则参考实现逐例等价且重复调用稳定', () => {
  const fixed = [
    '',
    'a',
    'A',
    'backgroundColor',
    'background-color',
    '-webkit-transform',
    'WebkitTransform',
    'MozBoxSizing',
    '--custom-prop',
    '--myVar',
    'cssFloat',
    'CSSFloat',
    'ABC',
    'aBCd',
    'fooBARBaz',
    'x-y-z',
    'x--y',
    '-1a',
    'a-1b',
    'a--b',
    'a-b-c',
    'aB-cD',
    '123',
    '__proto__',
    'constructor',
    'toString',
    'dataFooBar',
    'data-foo-bar-baz',
  ];
  for (const s of fixed) {
    assert.equal(camelToKebab(s), refCamelToKebab(s), `camelToKebab(${JSON.stringify(s)})`);
    assert.equal(kebabToCamel(s), refKebabToCamel(s), `kebabToCamel(${JSON.stringify(s)})`);
  }
  const alphabet = 'aAbBzZ09-_-.';
  const rnd = lcg(0x5eed666);
  for (let n = 0; n < 600; n++) {
    const len = Math.floor(rnd() * 12);
    let s = '';
    for (let i = 0; i < len; i++) s += alphabet[Math.floor(rnd() * alphabet.length)];
    assert.equal(camelToKebab(s), refCamelToKebab(s), `fuzz camelToKebab(${JSON.stringify(s)})`);
    assert.equal(kebabToCamel(s), refKebabToCamel(s), `fuzz kebabToCamel(${JSON.stringify(s)})`);
  }
});

test('命名转换连续调用无跨调用状态残留（lastIndex 防串）', () => {
  const seq = ['A', 'bC', 'dEfG', '', '--xY', 'a-b', '-c-d', 'Z'];
  const firstC2K = seq.map((s) => camelToKebab(s));
  const firstK2C = seq.map((s) => kebabToCamel(s));
  for (let round = 0; round < 5; round++) {
    assert.deepEqual(seq.map((s) => camelToKebab(s)), firstC2K);
    assert.deepEqual(seq.map((s) => kebabToCamel(s)), firstK2C);
  }
  // 首次/末次大写字符位置不影响后续调用
  assert.equal(camelToKebab('AaaA'), refCamelToKebab('AaaA'));
  assert.equal(camelToKebab('aAa'), refCamelToKebab('aAa'));
  assert.equal(camelToKebab('AaaA'), refCamelToKebab('AaaA'));
  assert.equal(kebabToCamel('-a-'), refKebabToCamel('-a-'));
  assert.equal(kebabToCamel('a-'), refKebabToCamel('a-'));
  assert.equal(kebabToCamel('-a-'), refKebabToCamel('-a-'));
});

test('camelToKebab/kebabToCamel 非字符串 coercing 与缓存逐出后仍正确', () => {
  assert.equal(camelToKebab(null), 'null');
  assert.equal(camelToKebab(undefined), 'undefined');
  assert.equal(camelToKebab(123), '123');
  assert.equal(camelToKebab({ toString: () => 'aB' }), 'a-b');
  assert.equal(kebabToCamel(null), 'null');
  assert.equal(kebabToCamel(undefined), 'undefined');
  assert.equal(kebabToCamel({ toString: () => 'a-b' }), 'aB');
  assert.equal(kebabToCamel(12), '12');

  // 超过 1024 项有界缓存上限清空后，旧/新键仍返回正确值
  const old = camelToKebab('oldKeyName');
  assert.equal(old, 'old-key-name');
  for (let i = 0; i < 1100; i++) {
    assert.equal(camelToKebab(`k${i}Part`), `k${i}-part`);
    assert.equal(kebabToCamel(`k${i}-part`), `k${i}Part`);
  }
  assert.equal(camelToKebab('oldKeyName'), 'old-key-name');
  assert.equal(kebabToCamel('old-key-name'), 'oldKeyName');
  assert.equal(camelToKebab('k1099Part'), 'k1099-part');
  assert.equal(kebabToCamel('k1099-part'), 'k1099Part');
});

test('dataset/style prop 转换与 -- 前缀、cssFloat 语义不变', () => {
  assert.equal(datasetKeyToAttrKey('fooBar'), 'foo-bar');
  assert.equal(datasetKeyToAttrKey(123), '123');
  assert.equal(attrKeyToDatasetKey('data-foo-bar'), 'fooBar');
  assert.equal(attrKeyToDatasetKey('data-fooBar'), 'fooBar');
  for (let i = 0; i < 3; i++) {
    assert.equal(toCamelStyleProp('background-color'), 'backgroundColor');
    assert.equal(toCamelStyleProp('--my-var'), '--my-var');
    assert.equal(toCamelStyleProp('cssFloat'), 'float');
    assert.equal(toKebabStyleProp('backgroundColor'), 'background-color');
    assert.equal(toKebabStyleProp('--my-var'), '--my-var');
    assert.equal(toKebabStyleProp('cssFloat'), 'float');
  }
});

test('class 词法与 validateClassToken 语义不变', () => {
  assert.equal(validateClassToken('foo'), 'foo');
  assert.equal(validateClassToken(123), '123');
  assert.throws(() => validateClassToken(''), TypeError);
  for (const bad of ['a b', 'a\tb', 'a\nb', 'a\fb', 'a\rb', ' ']) {
    assert.throws(() => validateClassToken(bad), TypeError);
  }
  // NBSP 不是 HTML ASCII 空白，保留在 token 内
  assert.equal(validateClassToken('a\u00a0b'), 'a\u00a0b');

  const classNames = ['', '   ', 'a', 'a b', ' a  b ', 'a a', 'a\tb\nc\fd\re', 'a\u00a0b c', 0];
  for (const cn of classNames) {
    assert.deepEqual(parseClassList(cn), refParseClassList(cn), `parseClassList(${JSON.stringify(cn)})`);
    assert.deepEqual(parseClassTokenList(cn), refParseClassList(cn), `parseClassTokenList(${JSON.stringify(cn)})`);
  }
  // 查询 API coercion：null->"null"、undefined->"undefined"；className setter 语义 null->''
  assert.deepEqual(parseClassList(null), []);
  assert.deepEqual(parseClassList(undefined), []);
  assert.deepEqual(parseClassTokenList(null), ['null']);
  assert.deepEqual(parseClassTokenList(undefined), ['undefined']);
  assert.deepEqual(parseClassList('a b a c b'), ['a', 'b', 'c']);
});

test('classTokensMatch 快路径 _cls 与回退 classList 逐例一致', () => {
  const queries = ['', '   ', 'a', 'a b', ' a  b ', 'a a', 'missing', 'a missing', 'a\u00a0b', 'null', 'undefined', 'A'];
  const elements = [makeElement([]), makeElement(['a']), makeElement(['a', 'b']), makeElement(['a', 'b', 'c']), makeElement(['a\u00a0b'])];
  for (const el of elements) {
    for (const q of queries) {
      const tokens = parseClassTokenList(q);
      const fallbackOracle = tokens.length > 0 && tokens.every((tk) => el.classList.contains(tk));
      const fast = classTokensMatch(el, q);
      assert.equal(fast, fallbackOracle, `_cls path q=${JSON.stringify(q)} cls=${JSON.stringify(el._cls)}`);
      const elNoCls = { classList: el.classList };
      assert.equal(classTokensMatch(elNoCls, q), fallbackOracle, `fallback q=${JSON.stringify(q)} cls=${JSON.stringify(el._cls)}`);
      // 连续两次调用结果必须一致
      assert.equal(classTokensMatch(el, q), fast);
    }
  }
  assert.equal(classTokensMatch({ _cls: [] }, ''), false);
  assert.equal(classTokensMatch({ _cls: ['a'] }, null), false);
  assert.equal(classTokensMatch({ _cls: ['null'] }, null), true);
  assert.equal(classTokensMatch({ _cls: ['a', 'b'] }, 'b a'), true);
  assert.equal(classTokensMatch({ _cls: ['ab', 'x'] }, 'a b'), false);
  assert.throws(() => classTokensMatch({}, 'a'), TypeError);
});

test('tagUpperMatches 快路径与 live 回退一致', () => {
  const el = { _tagUpper: 'DIV', _tagDisplay: 'div', tagName: 'div' };
  assert.equal(tagUpperMatches(el, 'DIV'), true);
  assert.equal(tagUpperMatches(el, 'SPAN'), false);
  el.tagName = 'span';
  assert.equal(tagUpperMatches(el, 'SPAN'), true);
  assert.equal(tagUpperMatches(el, 'DIV'), false);
  assert.equal(tagUpperMatches({ tagName: 'straße' }, 'STRASSE'), true);
});

test('canonicalSvgTagName/canonicalAttrName 白名单与大小写语义不变', () => {
  const cases = [
    [null, ''],
    [undefined, ''],
    ['', ''],
    ['lineargradient', 'linearGradient'],
    ['LINEARGRADIENT', 'LINEARGRADIENT'],
    ['LinearGradient', 'LinearGradient'],
    ['clippath', 'clipPath'],
    ['foreignobject', 'foreignObject'],
    ['div', 'div'],
    ['unknown', 'unknown'],
    ['DIV', 'DIV'],
    ['constructor', 'constructor'],
    ['__proto__', '__proto__'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(canonicalSvgTagName(input), expected, `canonicalSvgTagName(${JSON.stringify(input)})`);
    // 重复调用不得因共享正则 lastIndex 改变结果
    assert.equal(canonicalSvgTagName(input), expected);
    assert.equal(canonicalSvgTagName(input), expected);
  }
  for (const key of Object.keys(SVG_TAG_CASE_MAP)) {
    assert.equal(canonicalSvgTagName(key), SVG_TAG_CASE_MAP[key]);
    assert.equal(canonicalSvgTagName(key.toUpperCase()), key.toUpperCase());
  }
  const attrCases = [
    [null, false, ''],
    [undefined, true, ''],
    ['viewBox', true, 'viewBox'],
    ['viewbox', true, 'viewBox'],
    ['VIEWBOX', true, 'viewBox'],
    ['viewbox', false, 'viewbox'],
    ['preserveaspectratio', true, 'preserveAspectRatio'],
    ['xchannelselector', true, 'xChannelSelector'],
    ['data-foo', true, 'data-foo'],
    ['class', true, 'class'],
    ['CLASS', true, 'class'],
    ['constructor', true, 'constructor'],
    ['hasownproperty', true, 'hasownproperty'],
  ];
  for (const [input, isSvg, expected] of attrCases) {
    assert.equal(canonicalAttrName(input, isSvg), expected, `canonicalAttrName(${JSON.stringify(input)}, ${isSvg})`);
    assert.equal(canonicalAttrName(input, isSvg), expected);
  }
  for (const key of Object.keys(SVG_ATTR_CASE_MAP)) {
    assert.equal(canonicalAttrName(key.toUpperCase(), true), SVG_ATTR_CASE_MAP[key]);
    assert.equal(canonicalAttrName(key.toUpperCase(), false), key);
  }
  // 共享非 /g 模块级正则：无 lastIndex 残留
  assert.ok(!ASCII_UPPER_RE.global);
  assert.ok(!ASCII_WHITESPACE_RE.global);
  assert.equal(ASCII_WHITESPACE_RE.test(' '), true);
  assert.equal(ASCII_WHITESPACE_RE.test('\u00a0'), false);
  assert.equal(SVG_NS, 'http://www.w3.org/2000/svg');
  assert.equal(HTML_NS, 'http://www.w3.org/1999/xhtml');
});

test('compareTreeOrder 与 isAncestorFieldsetDisabled 语义不变', () => {
  const root = { nodeType: 1, parentNode: null, childNodes: [] };
  const a = { nodeType: 1, parentNode: root, childNodes: [], nodeId: 1 };
  const b = { nodeType: 1, parentNode: root, childNodes: [], nodeId: 2 };
  const a1 = { nodeType: 1, parentNode: a, childNodes: [], nodeId: 3 };
  const a2 = { nodeType: 1, parentNode: a, childNodes: [], nodeId: 4 };
  root.childNodes = [a, b];
  a.childNodes = [a1, a2];
  assert.equal(compareTreeOrder(a, a), 0);
  assert.ok(compareTreeOrder(a, b) < 0);
  assert.ok(compareTreeOrder(b, a) > 0);
  assert.ok(compareTreeOrder(a1, a2) < 0);
  assert.ok(compareTreeOrder(a1, b) < 0);
  assert.ok(compareTreeOrder(b, a1) > 0);

  const attrs = new Map([['disabled', '']]);
  const fieldset = { nodeType: 1, _tagLower: 'fieldset', _attrs: attrs, parentNode: null, childNodes: [] };
  const legend = { nodeType: 1, _tagLower: 'legend', parentNode: fieldset, childNodes: [] };
  const input = { nodeType: 1, _tagLower: 'input', parentNode: fieldset, childNodes: [] };
  const labelInLegend = { nodeType: 1, _tagLower: 'label', parentNode: legend, childNodes: [] };
  const legend2 = { nodeType: 1, _tagLower: 'legend', parentNode: fieldset, childNodes: [] };
  const inputInLegend2 = { nodeType: 1, _tagLower: 'input', parentNode: legend2, childNodes: [] };
  fieldset.childNodes = [legend, input, legend2];
  legend.childNodes = [labelInLegend];
  legend2.childNodes = [inputInLegend2];
  assert.equal(isAncestorFieldsetDisabled(input), true);
  assert.equal(isAncestorFieldsetDisabled(labelInLegend), false);
  assert.equal(isAncestorFieldsetDisabled(inputInLegend2), true);
  assert.equal(isAncestorFieldsetDisabled(fieldset), false);
  assert.equal(isAncestorFieldsetDisabled(null), false);
});

test('readViewportSize 候选顺序、数值口径不变且敌对 getter fail-closed 抛错', () => {
  assert.equal(readViewportSize(null), null);
  assert.equal(readViewportSize(42), null);
  assert.equal(readViewportSize({}), null);
  assert.deepEqual(readViewportSize({ _viewport: { width: 100, height: 200 } }), { width: 100, height: 200 });
  assert.deepEqual(readViewportSize({ viewport: { innerWidth: 300, innerHeight: 400 } }), { width: 300, height: 400 });
  assert.deepEqual(readViewportSize({ defaultView: { width: ' 320 ', height: '480' } }), { width: 320, height: 480 });
  assert.deepEqual(
    readViewportSize({ _viewport: { width: NaN, height: 10 }, viewport: { width: 5, height: 6 }, defaultView: { width: 7, height: 8 } }),
    { width: 5, height: 6 },
  );
  assert.equal(readViewportSize({ viewport: { width: -1, height: 10 } }), null);
  assert.equal(readViewportSize({ viewport: { width: 0, height: 0 } }).width, 0);
  assert.equal(readViewportSize({ viewport: { width: '  ', height: 5 } }), null);
  assert.equal(readViewportSize({ viewport: { width: Infinity, height: 5 } }), null);
  const boomErr = new Error('boom');
  const hostile = {
    get _viewport() { throw boomErr; },
    viewport: { width: '12', height: '34' },
  };
  assert.throws(() => readViewportSize(hostile), (err) => err === boomErr);
  const allHostile = {
    get _viewport() { throw boomErr; },
    get viewport() { throw boomErr; },
    get defaultView() { throw boomErr; },
  };
  assert.throws(() => readViewportSize(allHostile), (err) => err === boomErr);
  assert.throws(
    () => readViewportSize({
      defaultView: { get width() { throw boomErr; }, innerWidth: 64, innerHeight: 32 },
    }),
    (err) => err === boomErr,
  );
  // 多次调用读取相同结构结果一致（无模块级可变中间状态）
  const doc = { viewport: { width: 800, height: 600 } };
  for (let i = 0; i < 3; i++) assert.deepEqual(readViewportSize(doc), { width: 800, height: 600 });
});
