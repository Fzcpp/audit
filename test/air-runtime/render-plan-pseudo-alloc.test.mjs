// M748 hot-path allocation reduction: equivalence and invariant pins for render-plan-pseudo.mjs.
//
// Covers the string-free rewrite of `normalizePseudoElementName` and of the unresolvable-function
// scan behind `normalizePseudoContent`, plus the shared traversal stack in
// `preparePseudoElements`. The reference oracles below restate the previous behaviour verbatim
// (trim/lowercase/startsWith slicing; `pseudoContentOutsideQuotes` + RegExp; full content
// normalization), so every input that reached the old code must produce the same result.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  PSEUDO_BEFORE,
  PSEUDO_DESCRIPTOR_KEYS,
  normalizePseudoDescriptor,
  normalizePseudoElementName,
  preparePseudoElements,
} from '../../src/air-runtime/render-plan-pseudo.mjs';

const SRC = readFileSync(new URL('../../src/air-runtime/render-plan-pseudo.mjs', import.meta.url), 'utf8');

function styleRecordV2Words() {
  const words = new Uint32Array(128);
  words[0] = 11;
  return words;
}

// --- reference implementations of the pre-rewrite string logic -------------------------------

const REF_NAME_BY_KEY = Object.freeze(Object.assign(Object.create(null), {
  before: '::before',
  after: '::after',
}));

function refNormalizePseudoElementName(value) {
  if (value === '::before' || value === '::after') return value;
  if (typeof value !== 'string') return null;
  let s = value.trim().toLowerCase();
  if (s.startsWith('::')) s = s.slice(2);
  else if (s.startsWith(':')) s = s.slice(1);
  const hit = REF_NAME_BY_KEY[s];
  return hit === undefined ? null : hit;
}

const REF_UNRESOLVABLE = /\b(?:attr|counters?|url)\s*\(/i;
const REF_KEYWORDS = new Set([
  'none', 'normal', 'open-quote', 'close-quote', 'no-open-quote', 'no-close-quote',
]);

function refIsCssWhitespaceCode(code) {
  return code === 32
    || (code >= 9 && code <= 13)
    || code === 0xa0
    || code === 0x1680
    || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028
    || code === 0x2029
    || code === 0x202f
    || code === 0x205f
    || code === 0x3000
    || code === 0xfeff;
}

function refIsHexDigitCode(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function refOutsideQuotes(s) {
  const len = s.length;
  let out = '';
  let i = 0;
  let segStart = 0;
  while (i < len) {
    const code = s.charCodeAt(i);
    if (code === 34 || code === 39) {
      if (i > segStart) out += s.slice(segStart, i);
      i += 1;
      while (i < len) {
        const inner = s.charCodeAt(i);
        if (inner === 92) {
          i += 2;
          continue;
        }
        i += 1;
        if (inner === code) break;
      }
      out += ' ';
      segStart = i;
      continue;
    }
    i += 1;
  }
  if (segStart < len) out += s.slice(segStart);
  return out;
}

function refDecodeCssContentStrings(text) {
  const s = text.trim();
  if (!s) return null;
  const len = s.length;
  let i = 0;
  let out = '';
  let sawString = false;
  while (i < len) {
    while (i < len && refIsCssWhitespaceCode(s.charCodeAt(i))) i += 1;
    if (i >= len) break;
    const quoteCode = s.charCodeAt(i);
    if (quoteCode !== 34 && quoteCode !== 39) return null;
    sawString = true;
    i += 1;
    let closed = false;
    while (i < len) {
      const code = s.charCodeAt(i);
      if (code === 92 && i + 1 < len) {
        const nextCode = s.charCodeAt(i + 1);
        if (refIsHexDigitCode(nextCode)) {
          let j = i + 1;
          let hexCount = 0;
          let codePoint = 0;
          while (j < len && hexCount < 6 && refIsHexDigitCode(s.charCodeAt(j))) {
            const c = s.charCodeAt(j);
            const digit = c <= 57 ? c - 48 : (c <= 70 ? c - 55 : c - 87);
            codePoint = codePoint * 16 + digit;
            j += 1;
            hexCount += 1;
          }
          if (j < len && refIsCssWhitespaceCode(s.charCodeAt(j))) j += 1;
          out += codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '\ufffd';
          i = j;
          continue;
        }
        if (nextCode === 110) out += '\n';
        else if (nextCode === 116) out += '\t';
        else if (nextCode !== 10) out += s[i + 1];
        i += 2;
        continue;
      }
      if (code === quoteCode) {
        closed = true;
        i += 1;
        break;
      }
      out += s[i];
      i += 1;
    }
    if (!closed) return null;
  }
  return sawString ? out : null;
}

function refNormalizeContent(content, text) {
  if (typeof text === 'string' && text.length > 0) return text;
  if (typeof content !== 'string') return '';
  const trimmed = content.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 14 && REF_KEYWORDS.has(trimmed.toLowerCase())) return '';
  if (REF_UNRESOLVABLE.test(trimmed) && REF_UNRESOLVABLE.test(refOutsideQuotes(trimmed))) return '';
  const decoded = refDecodeCssContentStrings(content);
  return decoded !== null ? decoded : content;
}

function contentOfRaw(content, text) {
  return normalizePseudoDescriptor({ origin: 0, pseudo: '::before', content, text }, null, null, 0).content;
}

function lcg(seed0) {
  let seed = seed0 >>> 0;
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
}

// --- normalizePseudoElementName equivalence --------------------------------------------------

test('M748 normalizePseudoElementName matches the reference oracle across ASCII variants', () => {
  const corpus = [
    '::before', '::after', '::BEFORE', '::After', ':before', ':after', 'before', 'after', 'BEFORE', 'After',
    ' before ', '  ::after\t', '\n::before\r\n', '\u00a0after\u00a0', '\ufeffbefore', '::before:', ':after:',
    '::marker', '', '   ', ':', '::', ':::before', ':before ', 'before:', 'befor', 'beforee', '::beforex',
    '::befor', 'aft', '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'before\u0000', 'befor\u0000e',
    'before after', '::before::after', ':\u0131before', '\u212Aafter', '\u0130before', 'bef\u00f6re',
    '\u3000after\u2028', '\u2000before\u205f', 'b', 'be', 'befor', 'beforee', 'afte', 'afterr',
  ];
  for (const value of corpus) {
    assert.equal(normalizePseudoElementName(value), refNormalizePseudoElementName(value), `value=${JSON.stringify(value)}`);
  }
  for (const nonString of [null, undefined, 42, 0, -1, NaN, true, false, {}, [], ['before'], new String('::before')]) {
    assert.equal(normalizePseudoElementName(nonString), refNormalizePseudoElementName(nonString));
  }
});

test('M748 normalizePseudoElementName random fuzz matches the reference oracle', () => {
  const next = lcg(0x5eed748);
  const alphabet = ['b', 'e', 'f', 'o', 'r', 'a', 't', 'B', 'E', 'F', 'A', ':', ' ', '\t', '\u00a0', '\u3000', '\ufeff', '\u2028', 'x', '1', '_', '-'];
  for (let n = 0; n < 4000; n += 1) {
    const len = next() % 12;
    let s = '';
    for (let k = 0; k < len; k += 1) s += alphabet[next() % alphabet.length];
    assert.equal(normalizePseudoElementName(s), refNormalizePseudoElementName(s), `s=${JSON.stringify(s)}`);
  }
});

// --- unresolvable function scan equivalence ---------------------------------------------------

test('M748 content normalization matches the reference pipeline across CSS content cases', () => {
  const pairs = [
    ['attr(data-x)', ''],
    ['ATTR(data-x)', ''],
    ['counter(item)', ''],
    ['COUNTERS(item, ".")', ''],
    ['url(icon.svg)', ''],
    ['URL( "a" )', ''],
    ['pre attr(data-x)', ''],
    ['xurl(a)', 'xurl(a)'],
    ['urls(a)', 'urls(a)'],
    ['attribution(a)', 'attribution(a)'],
    ['attribute(a)', 'attribute(a)'],
    ['counterfeit(a)', 'counterfeit(a)'],
    ['counter (a)', ''],
    ['attr (a)', ''],
    ['counters (a)', ''],
    ['u\u0301rl(a)', 'u\u0301rl(a)'],
    ['attr\n(data-x)', ''],
    ['url\t(a)', ''],
    ['attr\u00a0(a)', ''],
    ['attr\u3000(a)', ''],
    ['attr\u2028(a)', ''],
    ['"attr(a)"', 'attr(a)'],
    ["'url(a)'", 'url(a)'],
    ['"counter(x)"', 'counter(x)'],
    ['"a" attr(x)', ''],
    ['"a\\"attr(x)"', 'a"attr(x)'],
    ["'a\\'url(x)' url(y)", ''],
    ['"a\\\\" attr(x)', ''],
    ['pre "counter(x)" attr(y)', ''],
    ['attr("x")', ''],
    ['counters("a", "b")', ''],
    ['url("x y")', ''],
    ['counter\u0000(a)', 'counter\u0000(a)'],
    ['xattr(a)', 'xattr(a)'],
    ['_attr(a)', '_attr(a)'],
    ['9attr(a)', '9attr(a)'],
    ['attr_', 'attr_'],
    ['attr', 'attr'],
    ['counter', 'counter'],
    ['counters', 'counters'],
    ['url', 'url'],
    ['counter(x) attr(y)', ''],
    ['"unterminated attr(x)', '"unterminated attr(x)'],
    ["'unterminated counter(x)", "'unterminated counter(x)"],
    ['"x" "y" url(z)', ''],
    ['attr()', ''],
    ['counter()', ''],
    ['counters()', ''],
    ['url ()', ''],
    ['"url (x)" attr (y)', ''],
    ['plain text', 'plain text'],
    ['none', ''],
    ['NORMAL', ''],
    ['  open-quote  ', ''],
    ['normal-extra', 'normal-extra'],
    ['"\\41"', 'A'],
    ['"a" "b"', 'ab'],
  ];
  for (const [content, expected] of pairs) {
    assert.equal(contentOfRaw(content, undefined), expected, `content=${JSON.stringify(content)}`);
    assert.equal(contentOfRaw(content, undefined), refNormalizeContent(content, undefined), `ref content=${JSON.stringify(content)}`);
  }
  assert.equal(contentOfRaw('"ignored"', '  keep  '), '  keep  ');
  assert.equal(contentOfRaw(undefined, undefined), '');
  assert.equal(contentOfRaw(42, undefined), '');
  assert.equal(contentOfRaw('plain', ''), 'plain');
});

test('M748 content normalization random fuzz matches the reference pipeline', () => {
  const next = lcg(0x748ca5e);
  const atoms = [
    'attr', 'counter', 'counters', 'url', 'x', ' ', '(', ')', '"', "'", '\\', '\t', '\n', '\u00a0',
    'A', 'U', 'R', 'l', 's', '.', ',', '0', '4', '1', 'n', 't', 'e', 'r',
  ];
  for (let n = 0; n < 4000; n += 1) {
    const len = 1 + (next() % 14);
    let s = '';
    for (let k = 0; k < len; k += 1) s += atoms[next() % atoms.length];
    assert.equal(contentOfRaw(s, undefined), refNormalizeContent(s, undefined), `s=${JSON.stringify(s)}`);
  }
});

// --- preparePseudoElements traversal / stack reuse -------------------------------------------

test('M748 preparePseudoElements reuses its traversal stack yet keeps results independent', () => {
  const words = styleRecordV2Words();
  const leaf = { nodeType: 1, tagName: 'B', childNodes: [] };
  const mid = { nodeType: 1, tagName: 'P', children: [leaf] };
  const text = { nodeType: 3, textContent: 't' };
  const root = { nodeType: 1, tagName: 'DIV', childNodes: [mid, text] };
  const rootStyle = { color: 'red' };
  const leafStyle = { color: 'blue' };
  const options = {
    getPseudoStyle: (node, pseudo) => {
      if (pseudo !== '::before') return null;
      if (node === root) return { style: rootStyle, text: 'root', styleRecordV2: words };
      if (node === leaf) return { style: leafStyle, content: '"esc\\41"' };
      return null;
    },
  };
  const first = preparePseudoElements(root, options);
  const second = preparePseudoElements(root, options);
  const third = preparePseudoElements(root, options);
  assert.deepStrictEqual(first, second);
  assert.deepStrictEqual(second, third);
  assert.notStrictEqual(first, second);
  assert.notStrictEqual(first[0], second[0]);
  assert.deepStrictEqual(first.map((d) => [d.originNode, d.pseudo, d.order, d.content]), [
    [root, PSEUDO_BEFORE, 0, 'root'],
    [leaf, PSEUDO_BEFORE, 1, '"esc\\41"'],
  ]);
  assert.equal(contentOfRaw('"esc\\41"', undefined), 'escA');
  assert.equal(first[0].style, rootStyle);
  assert.equal(first[0].styleRecordV2, words);
  assert.equal(first[1].style, leafStyle);
  assert.deepStrictEqual(Object.keys(first[1]).sort(), ['content', 'layoutBox', 'order', 'originNode', 'pseudo', 'style']);
});

test('M748 preparePseudoElements keeps depth-first order when hooks re-enter it', () => {
  const child = { nodeType: 1, tagName: 'SPAN', childNodes: [] };
  const root = { nodeType: 1, tagName: 'DIV', childNodes: [child] };
  let nested = null;
  const result = preparePseudoElements(root, {
    getPseudoStyle: (node, pseudo) => {
      if (pseudo === '::after') return { style: { color: 'green' }, text: `after:${node.tagName}` };
      if (node === root) {
        if (nested === null) {
          nested = preparePseudoElements(child, {
            getPseudoStyle: (n, p) => (p === '::before' ? { content: `inner:${n.tagName}` } : null),
          });
        }
        return { style: { color: 'red' }, text: 'root-before' };
      }
      return null;
    },
  });
  assert.deepStrictEqual(nested.map((d) => [d.originNode, d.pseudo, d.order, d.content]), [
    [child, '::before', 0, 'inner:SPAN'],
  ]);
  assert.deepStrictEqual(result.map((d) => [d.originNode, d.pseudo, d.order, d.content]), [
    [root, '::before', 0, 'root-before'],
    [root, '::after', 1, 'after:DIV'],
    [child, '::after', 2, 'after:SPAN'],
  ]);
});

test('M748 preparePseudoElements nested call from a sibling hook leaves the outer stack intact', () => {
  const a = { nodeType: 1, tagName: 'A', childNodes: [] };
  const b = { nodeType: 1, tagName: 'B', childNodes: [] };
  const c = { nodeType: 1, tagName: 'C', childNodes: [] };
  const root = { nodeType: 1, tagName: 'ROOT', childNodes: [a, b, c] };
  let nested = null;
  const outer = preparePseudoElements(root, {
    getPseudoStyle: (node, pseudo) => {
      if (pseudo !== '::before') return null;
      if (node === b) {
        nested = preparePseudoElements(c, {
          getPseudoStyle: (n, p) => (p === '::after' ? { content: `inner:${n.tagName.toLowerCase()}` } : null),
        });
        return { content: 'outer:b' };
      }
      return { content: `outer:${node.tagName.toLowerCase()}` };
    },
  });
  assert.deepStrictEqual(nested.map((d) => [d.originNode, d.content]), [[c, 'inner:c']]);
  assert.deepStrictEqual(outer.map((d) => [d.originNode, d.content, d.order]), [
    [root, 'outer:root', 0],
    [a, 'outer:a', 1],
    [b, 'outer:b', 2],
    [c, 'outer:c', 3],
  ]);
});

test('M748 preparePseudoElements restores shared traversal state after a throwing hook', () => {
  const child = { nodeType: 1, tagName: 'I', childNodes: [] };
  const root = { nodeType: 1, tagName: 'DIV', childNodes: [child] };
  assert.throws(() => preparePseudoElements(root, {
    getPseudoStyle: (node, pseudo) => {
      if (node === root && pseudo === '::after') throw new Error('boom');
      return { content: 'x' };
    },
  }), /boom/);
  const after = preparePseudoElements(root, {
    getPseudoStyle: (node, pseudo) => (pseudo === '::before' ? { content: node.tagName.toLowerCase() } : null),
  });
  assert.deepStrictEqual(after.map((d) => [d.originNode, d.pseudo, d.order, d.content]), [
    [root, '::before', 0, 'div'],
    [child, '::before', 1, 'i'],
  ]);
  assert.throws(() => preparePseudoElements(null), TypeError);
  assert.throws(() => preparePseudoElements({}, {}), /getPseudoStyle/);
});

// --- source-level pins for the allocation cuts ------------------------------------------------

function functionBody(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  const end = src.indexOf('\n}', start);
  assert.notEqual(end, -1, `${name} must terminate`);
  return src.slice(start, end);
}

test('M748 source pins: no per-call stack array, no blanked-string copy, LF only', () => {
  assert.equal(SRC.includes('\r'), false, 'render-plan-pseudo.mjs must use LF line endings');
  assert.equal(SRC.includes('pseudoContentOutsideQuotes'), false, 'blanked-string copy must be gone');
  assert.equal(SRC.includes('childrenOf'), false, 'childrenOf lookup/import must be gone');
  assert.equal(SRC.includes("for (const key of ['runs'"), false, 'run-key array must not be rebuilt per pseudo');
  assert.match(SRC, /const PSEUDO_TRAVERSAL_STACK = \[\];/);
  assert.match(SRC, /const objectHasOwnProp = Object\.prototype\.hasOwnProperty;/);
  assert.match(SRC, /function hasUnresolvableFunctionOutsideQuotes\(/);
  assert.equal(/\bfrom\s*['"]node:/.test(SRC), false);
  assert.equal(/\r/.test(SRC), false);
  assert.equal(PSEUDO_DESCRIPTOR_KEYS.has('backgroundLayers'), true);
  const nameBody = functionBody(SRC, 'normalizePseudoElementName');
  assert.equal(nameBody.includes('.trim()'), false);
  assert.equal(nameBody.includes('.toLowerCase()'), false);
  assert.equal(nameBody.includes('.startsWith('), false);
  assert.equal(nameBody.includes('.slice('), false);
  assert.match(nameBody, /PSEUDO_NAME_BY_KEY\[value\]/);
});
