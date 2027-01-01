import test from 'node:test';
import assert from 'node:assert/strict';

import {
  camelToKebab,
  kebabToCamel,
  toCamelStyleProp,
  toKebabStyleProp,
  datasetKeyToAttrKey,
  attrKeyToDatasetKey,
} from '../../src/air-vnode/helpers.mjs';

// 与原实现逐字一致的无缓存参考实现。
const refKebabToCamel = (name) => String(name).replace(/-([a-zA-Z])/g, (_m, c) => c.toUpperCase());
const refCamelToKebab = (name) => String(name).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());

test('kebabToCamel memoized results match the uncached reference across input shapes', () => {
  const inputs = [
    'background-color',
    'margin-top',
    'border-top-left-radius',
    '--my-var',
    '-webkit-transform',
    '-moz-user-select',
    '-ms-transform',
    'a--b',
    'a-b-c',
    'grid-column-2',
    'font-size-',
    'backgroundColor',
    'WebkitTransform',
    'plain',
    '',
    '-',
    '--',
    'x-1-y',
  ];
  for (const input of inputs) {
    assert.equal(kebabToCamel(input), refKebabToCamel(input), `parity for ${JSON.stringify(input)}`);
  }
});

test('camelToKebab memoized results match the uncached reference across input shapes', () => {
  const inputs = [
    'backgroundColor',
    'marginTop',
    'WebkitTransform',
    'MozUserSelect',
    'msTransform',
    '--myVar',
    '--my-var',
    'background-color',
    'plain',
    '',
    'A',
    'aB',
    'ABC',
  ];
  for (const input of inputs) {
    assert.equal(camelToKebab(input), refCamelToKebab(input), `parity for ${JSON.stringify(input)}`);
  }
});

test('repeated calls return identical cached values and keep adjacent keys isolated', () => {
  for (let i = 0; i < 3; i++) {
    assert.equal(kebabToCamel('background-color'), 'backgroundColor');
    assert.equal(kebabToCamel('margin-top'), 'marginTop');
    assert.equal(kebabToCamel('background-color'), 'backgroundColor');
    assert.equal(camelToKebab('backgroundColor'), 'background-color');
    assert.equal(camelToKebab('marginTop'), 'margin-top');
    assert.equal(camelToKebab('backgroundColor'), 'background-color');
  }
  assert.strictEqual(kebabToCamel('background-color'), kebabToCamel('background-color'));
  assert.strictEqual(camelToKebab('backgroundColor'), camelToKebab('backgroundColor'));
  // 空字符串也是合法缓存值（不能被当作未命中）。
  assert.equal(kebabToCamel(''), '');
  assert.equal(kebabToCamel(''), '');
  assert.equal(camelToKebab(''), '');
  assert.equal(camelToKebab(''), '');
});

test('non-string inputs preserve coercion, return value and exception semantics', () => {
  const nonStrings = [null, undefined, 42, 0, true, false, NaN, Symbol('s'), ['a-b'], { toString: () => 'foo-bar' }];
  for (const input of nonStrings) {
    assert.equal(kebabToCamel(input), refKebabToCamel(input));
    assert.equal(camelToKebab(input), refCamelToKebab(input));
    assert.equal(kebabToCamel(input), refKebabToCamel(input));
    assert.equal(camelToKebab(input), refCamelToKebab(input));
  }
  assert.equal(kebabToCamel(null), 'null');
  assert.equal(kebabToCamel(undefined), 'undefined');
  assert.equal(kebabToCamel(42), '42');
  assert.equal(camelToKebab(null), 'null');
  assert.equal(camelToKebab(undefined), 'undefined');

  let coercions = 0;
  const counting = {
    toString() {
      coercions += 1;
      return 'x-y';
    },
  };
  assert.equal(kebabToCamel(counting), 'xY');
  assert.equal(kebabToCamel(counting), 'xY');
  assert.equal(coercions, 2, 'non-string coercion still runs on every call');

  const boom = {
    toString() {
      throw new RangeError('bad toString');
    },
  };
  assert.throws(() => kebabToCamel(boom), RangeError);
  assert.throws(() => kebabToCamel(boom), RangeError);
  assert.throws(() => camelToKebab(boom), RangeError);
});

test('cache keys that collide with Object.prototype names stay safe', () => {
  for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.equal(kebabToCamel(key), refKebabToCamel(key));
    assert.equal(camelToKebab(key), refCamelToKebab(key));
    assert.equal(kebabToCamel(key), refKebabToCamel(key));
    assert.equal(camelToKebab(key), refCamelToKebab(key));
  }
});

test('cache stays bounded and correct after more than 1024 distinct keys', () => {
  for (let i = 0; i < 3000; i++) {
    const kebab = `prop-${i}-value`;
    assert.equal(kebabToCamel(kebab), refKebabToCamel(kebab));
    const camel = `prop${i}Value`;
    assert.equal(camelToKebab(camel), refCamelToKebab(camel));
  }
  // 溢出清空后旧键仍能正确重算，不返回错值。
  assert.equal(kebabToCamel('prop-0-value'), refKebabToCamel('prop-0-value'));
  assert.equal(kebabToCamel('prop-0-value'), 'prop-0Value');
  assert.equal(kebabToCamel('background-color'), 'backgroundColor');
  assert.equal(camelToKebab('prop0Value'), 'prop0-value');
  assert.equal(camelToKebab('backgroundColor'), 'background-color');
});

test('dependent helpers keep their documented outputs and exported signatures', () => {
  assert.equal(toCamelStyleProp('background-color'), 'backgroundColor');
  assert.equal(toKebabStyleProp('backgroundColor'), 'background-color');
  assert.equal(toCamelStyleProp('cssFloat'), 'float');
  assert.equal(toKebabStyleProp('cssFloat'), 'float');
  assert.equal(toCamelStyleProp('--my-var'), '--my-var');
  assert.equal(toKebabStyleProp('--myVar'), '--myVar');
  assert.equal(toCamelStyleProp('-webkit-transform'), 'WebkitTransform');
  assert.equal(toKebabStyleProp('WebkitTransform'), '-webkit-transform');
  assert.equal(datasetKeyToAttrKey('fooBar'), 'foo-bar');
  assert.equal(attrKeyToDatasetKey('data-foo-bar'), 'fooBar');
  assert.equal(kebabToCamel.length, 1);
  assert.equal(camelToKebab.length, 1);
});
