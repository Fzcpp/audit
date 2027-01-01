/**
 * M202 parity harness: Rust `crates/audit-svg-kernel` (`air_svg_*` wasm ABI
 * + SVG1 codec + serializer) over two independent SVG1 input packers: the
 * test-side packer in `./svg1-pack.mjs` and the production packer in
 * `src/air-svg/svg1-packer.mjs` (driven through `svg-core-adapter.mjs`).
 *
 * Every case packs the same duck-typed VNode tree + options into an SVG1
 * word stream (`packSvg1`), runs the committed wasm artifact, and asserts
 * the raw kernel output is byte-identical to the production core adapter
 * output and satisfies explicit CSS-spec markup expectations.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createSvgCoreAdapter } from '../../src/air-svg/svg-core-adapter.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  el,
  text,
  comment,
  chain,
  packSvg1,
} from './svg1-pack.mjs';
import { runRust, STATUS_OK, SVG1_ERROR } from './svg-kernel-wasm.mjs';

const encoder = new TextEncoder();
const coreBytes = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const unifiedCore = loadCoreWasm({
  wasmBytes: new Uint8Array(coreBytes.buffer, coreBytes.byteOffset, coreBytes.byteLength).slice(),
  abi: 5,
});
const svgCoreAdapter = createSvgCoreAdapter({ core: unifiedCore });

function expectMarkup(name, markup, expect) {
  if (expect === null || expect === undefined) return;
  if (typeof expect === 'string') {
    assert.equal(markup, expect, `${name}: explicit CSS-spec markup`);
    return;
  }
  if (expect instanceof RegExp) {
    assert.match(markup, expect, `${name}: CSS-spec markup pattern`);
    return;
  }
  if (Array.isArray(expect)) {
    for (const item of expect) expectMarkup(name, markup, item);
    return;
  }
  if (typeof expect === 'function') {
    expect(markup, name);
    return;
  }
  throw new TypeError('unexpected expectation kind');
}

function assertKernelParity(name, rootOrFactory, options = {}, expect = null) {
  const root = typeof rootOrFactory === 'function' ? rootOrFactory() : rootOrFactory;
  chain(root);
  const words = packSvg1(root, options);
  const rust = runRust(words);
  assert.equal(rust.setStatus, STATUS_OK, `${name}: set_input status`);
  assert.equal(rust.serializeStatus, STATUS_OK, `${name}: serialize status`);
  // Production adapter (unified core ABI 5 air_svg_* + production packer)
  // must produce the identical bytes as the raw kernel run over the test-side
  // packer for the same tree.
  const viaAdapter = svgCoreAdapter.serializeSvgNode(root, options);
  assert.equal(
    viaAdapter,
    rust.text,
    `${name}: raw kernel vs production adapter parity\nRUST: ${rust.text}\nADAPTER: ${viaAdapter}`,
  );
  assert.deepEqual(
    Array.from(rust.bytes),
    Array.from(encoder.encode(viaAdapter)),
    `${name}: raw kernel bytes match adapter UTF-8`,
  );
  assert.match(rust.text, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, `${name}: root xmlns`);
  assert.match(rust.text, /(?:<\/svg>|\/>)$/, `${name}: svg root`);
  expectMarkup(name, rust.text, expect);
  return rust.text;
}

function assertParity(name, rootOrFactory, options = {}, expect = null) {
  return assertKernelParity(name, rootOrFactory, options, expect);
}

// Standalone-kernel parity for fixes landed after the unified-core snapshot
// was built (attribute canonical casing, ECMAScript Number#toString edge
// formatting): asserts the committed `crates/audit-svg-kernel/dist/
// audit_svg_kernel.wasm` against the production adapter and explicit
// CSS-spec markup expectations.
function assertRustParity(name, rootOrFactory, options = {}, expect = null) {
  return assertKernelParity(name, rootOrFactory, options, expect);
}

// ---------- basic structure ----------

test('basic svg: xmlns, viewBox derived size, nested elements, comments dropped', () => {
  const out = assertParity('basic', () => el('svg', { viewBox: '0 0 24 24' }, [
    comment('drop me'),
    el('path', { d: 'M1 2L3 4', fill: 'red' }),
    el('g', { fill: 'none' }, [
      el('circle', { cx: '5', cy: '5', r: '4' }),
    ]),
  ]), {}, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">'
    + '<path d="M1 2L3 4" fill="red"/><g fill="none"><circle cx="5" cy="5" r="4"/></g></svg>');
  assert.match(out, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(out, /viewBox="0 0 24 24"/);
  assert.match(out, /width="24" height="24"/);
  assert.doesNotMatch(out, /drop me/);
});

test('width/height options: numbers, strings, px, percent; override and derivation', () => {
  assertParity('width number + height string', el('svg', { viewBox: '0 0 24 12' }, [
    el('rect', { width: '4', height: '4' }),
  ]), { width: 48, height: '100%' },
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 12" width="48" height="100%">'
    + '<rect width="4" height="4"/></svg>');
  assertParity('width px string', el('svg', {}), { width: '32px', height: '16px' },
    '<svg xmlns="http://www.w3.org/2000/svg" width="32px" height="16px"/>');
  assertParity('authored width/height kept when no options', el('svg', { width: '10', height: '10', viewBox: '0 0 24 12' }, [
    el('rect', { width: '4', height: '4' }),
  ]), {},
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 12">'
    + '<rect width="4" height="4"/></svg>');
  const overridden = assertParity('inline root width/height dropped when option overrides', el('svg', {
    viewBox: '0 0 24 24',
    style: 'width: 10px; height: 10px; fill: red',
  }), { width: 48 });
  assert.match(overridden, /\bwidth="48"/, 'width option wins');
  assert.doesNotMatch(overridden, /width="10px"/, 'inline root width dropped by option');
  assert.match(overridden, /style="height: 10px; fill: red"/, 'remaining inline declarations survive in order');
});

test('camelCase canonicalization for tags/attributes and extras', () => {
  const out = assertParity('canonical casing', () => el('svg', { viewbox: '0 0 24 24', preserveaspectratio: 'xMidYMid meet' }, [
    el('linearGradient', { id: 'g', gradientunits: 'userSpaceOnUse' }, [
      el('stop', { offset: '50%', 'stop-color': '#f00' }),
    ]),
    el('meshgradient', { id: 'm' }),
    el('solidcolor', { 'solid-color': 'red' }),
    el('hatchpath', { d: 'M0 0' }),
    el('feGaussianBlur', { stddeviation: '2' }),
    el('clipPath', { id: 'c' }),
  ]));
  assert.match(out, /\bviewBox="0 0 24 24"/);
  assert.match(out, /\bpreserveAspectRatio="xMidYMid meet"/);
  assert.match(out, /<linearGradient id="g" gradientUnits="userSpaceOnUse"><stop offset="50%" stop-color="#f00"\/><\/linearGradient>/);
  assert.match(out, /<meshGradient id="m"\/>/);
  assert.match(out, /<solidColor solid-color="red"\/>/);
  assert.match(out, /<hatchPath d="M0 0"\/>/);
  assert.match(out, /<feGaussianBlur stdDeviation="2"\/>/);
  assert.match(out, /<clipPath id="c"\/>/);
  assert.doesNotMatch(out, /viewbox=|gradientunits=|stddeviation=|preserveaspectratio=/);
});

test('text and attribute escaping + XML-safe filtering', () => {
  const out = assertParity('escaping', el('svg', { viewBox: '0 0 10 10', 'data-x': 'a "b" & <c>' }, [
    el('text', { x: '1', y: '2' }, [text('a < b & "c" > d')]),
    el('text', {}, [text('line\u0001break\u0000\u000b\u007f\uFFFE\uFDD0 end')]),
    el('text', {}, [text('ok \u00a0 \u2028 emoji \u{1F600}')]),
  ]));
  assert.match(out, /data-x="a &quot;b&quot; &amp; &lt;c>"/, 'attribute escaping: & " < only');
  assert.match(out, /<text x="1" y="2">a &lt; b &amp; "c" &gt; d<\/text>/, 'text escaping: & < > only');
  assert.match(out, /<text>linebreak end<\/text>/, 'XML-invalid control/noncharacter codepoints dropped');
  assert.equal(out.includes('<text>ok \u00a0 \u2028 emoji \u{1F600}</text>'), true, 'legal BMP/astral text preserved');
  assert.doesNotMatch(out, /&amp;amp;/, 'no double escaping');
});

test('unicode astral noncharacters are dropped from text/attrs', () => {
  // U+1FFFE is an XML noncharacter; U+1F600 is valid.
  const out = assertParity('astral', el('svg', { viewBox: '0 0 10 10', 'data-a': 'x\u{1FFFE}y\u{1F600}' }, [
    el('text', {}, [text('a\u{1FFFE}b\u{1FFFF}c\u{1F600}')]),
  ]));
  assert.equal(out.includes('data-a="xy\u{1F600}"'), true, 'astral noncharacter dropped from attribute');
  assert.equal(out.includes('<text>abc\u{1F600}</text>'), true, 'astral noncharacters dropped from text');
});

// ---------- tag/attr filtering ----------

test('drop tags with subtrees (script/SMIL/foreignObject/embedding)', () => {
  const out = assertParity('drops', el('svg', { viewBox: '0 0 24 24' }, [
    el('script', {}, [text('alert(1)')]),
    el('animate', { attributeName: 'x', values: '0;1' }),
    el('set', { attributeName: 'y' }),
    el('animateTransform', { attributeName: 'transform' }),
    el('foreignObject', { width: '10' }, [el('div', {}, [text('hi')])]),
    el('iframe', { src: 'https://example.com' }),
    el('circle', { r: '4' }, [el('set', { attributeName: 'y' })]),
    el('unknownTag', { x: '1' }, [text('gone')]),
  ]), {}, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">'
    + '<circle r="4"/></svg>');
  assert.doesNotMatch(out, /script|animate|foreignObject|iframe|unknownTag|gone/);
});

test('attribute filtering: events, xml:base, xmlns, namespaces, URLs, invalid names', () => {
  const out = assertParity('attrs', el('svg', {
    viewBox: '0 0 24 24',
    onload: 'boot()',
    xmlns: 'http://evil',
    'xmlns:xlink': 'http://evil',
    'xml:base': 'https://evil.example/',
    'xml:lang': 'en',
    'xml:space': 'preserve',
    'xml:id': 'root',
    'foo:bar': 'dropped',
    'xlink:show': 'new',
    'xlink:href': '#legacy',
    'data-on': 'ok',
    'on': 'bad',
    '1bad': 'name',
    'bad name': 'x',
    'data-ok': 'yes',
  }, [
    el('a', { href: 'https://evil.example/x' }, [el('circle', { r: '2' })]),
    el('use', { href: '#icon' }),
    el('use', { href: 'icons.svg#icon' }),
    el('image', { href: 'data:image/png;base64,iVBORw0KGgo=' }),
    el('image', { href: 'data:text/html,<script>' }),
    el('a', { href: ' JavaScript:alert(1)' }),
    el('a', { href: 'java\nscript:alert(1)' }),
    el('use', { 'xlink:href': 'https://evil.example/y#frag' }, [el('rect', { width: '1' })]),
  ]));
  assert.match(out, /xml:lang="en"/);
  assert.match(out, /xml:space="preserve"/);
  assert.match(out, /xml:id="root"/);
  assert.match(out, /data-on="ok"/);
  assert.match(out, /data-ok="yes"/);
  assert.match(out, /<a><circle r="2"\/><\/a>/, 'external href dropped, element kept');
  assert.match(out, /<use href="#icon"\/>/, 'fragment href kept');
  assert.match(out, /<use\/>/, 'relative non-fragment href dropped');
  assert.match(out, /<image href="data:image\/png;base64,iVBORw0KGgo="\/>/, 'data:image href kept');
  assert.doesNotMatch(
    out,
    /evil\.example|javascript|script:|data:text\/html|xml:base|foo:bar|xlink:show|onload|"on"|1bad|bad name/i,
  );
});

test('xlink:href on a descendant adds xmlns:xlink to the root', () => {
  const out = assertParity('xlink', el('svg', { viewBox: '0 0 10 10' }, [
    el('use', { 'xlink:href': '#legacy' }),
  ]), {}, '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" '
    + 'viewBox="0 0 10 10" width="10" height="10"><use xlink:href="#legacy"/></svg>');
  assert.match(out, /xmlns:xlink="http:\/\/www\.w3\.org\/1999\/xlink"/);
});

test('duplicate/case-colliding attribute names: first occurrence wins', () => {
  const node = el('svg', { viewBox: '0 0 10 10' });
  node._attrs = new Map([['fill', 'red'], ['FILL', 'blue'], ['viewbox', '0 0 1 1'], ['viewBox', '0 0 2 2']]);
  const out = assertParity('dup attrs', node, {},
    '<svg xmlns="http://www.w3.org/2000/svg" fill="red" viewBox="0 0 1 1" width="1" height="1"/>');
  assert.doesNotMatch(out, /blue|0 0 2 2/);
});

test('case-variant STYLE attribute on duck-typed nodes is ignored (exact style key)', () => {
  const out = assertParity('STYLE duck-typed', el('svg', { viewBox: '0 0 10 10' }, [
    el('path', { d: 'M0 0', STYLE: 'fill: red' }),
  ]));
  assert.doesNotMatch(out, /style=/);
  assert.match(out, /<path d="M0 0"\/>/);
});

// ---------- inline style + CSS sanitizer ----------

test('inline style declarations: sanitize, format, important, custom props ignored in emission', () => {
  const out = assertParity('inline decls', el('svg', { viewBox: '0 0 10 10' }, [
    el('path', {
      d: 'M0 0',
      style: 'opacity: 0.5; stroke-width: 2; fill: red !important; --paper: #f3ead8; color: var(--paper); ',
    }),
    el('path', { d: 'M1 1', style: 'fill: url(javascript:alert(1)); stroke: url(#ok); badProp: 1; behavior: x' }),
    el('path', { d: 'M2 2', style: 'stroke: url(https://evil.example/x) #f80; fill: url(#ok) red' }),
    el('path', { d: 'M3 3', style: 'fill: expression(alert(1)); stroke: /* c */ red' }),
    el('path', { d: 'M4 4', style: 'fill: red; background: url(data:image/png;base64,AAAA); cursor: url(#c)' }),
  ]));
  assert.match(out, /<path d="M0 0" style="opacity: 0\.5; stroke-width: 2; fill: red !important; --paper: #f3ead8; color: #f3ead8"\/>/,
    'declarations formatted in order with !important and var() resolved');
  assert.match(out, /<path d="M1 1" style="stroke: url\(#ok\); bad-prop: 1"\/>/,
    'javascript url dropped, camelCase prop normalized, unknown-but-safe prop kept');
  assert.match(out, /<path d="M2 2" style="stroke: #f80; fill: url\(#ok\) red"\/>/,
    'external url fallback stripped to color, local url+fallback kept');
  assert.match(out, /<path d="M3 3" style="stroke: red"\/>/, 'expression dropped, comment stripped');
  assert.match(out, /<path d="M4 4" style="fill: red; background: url\(data:image\/png;base64,AAAA\); cursor: url\(#c\)"\/>/,
    'safe data: background and fragment cursor kept verbatim');
  assert.doesNotMatch(out, /evil\.example|javascript:|expression|behavior/i);
});

test('paint sanitizer: safe and unsafe url()/resource function forms', () => {
  const values = [
    'url(#g)',
    'url( #g )',
    'url("https://evil.example/x")',
    'url(https://evil.example/x)',
    'url(https://evil.example/x) #f80',
    'url(data:image/png;base64,AAAA)',
    'url(data:image/png;base64,AA AA)',
    'url(javascript:alert(1))',
    'URL(#g)',
    'url( #g',
    'image-set(url(#a) 1x)',
    'image-set(url(https://evil.example/x) 1x)',
    '-webkit-image-set("#a" 1x)',
    'image("https://evil.example/x")',
    'src(url(#a))',
    'url(#a) red',
    'red',
    '#abc',
    'rgb(1, 2, 3)',
    'rgba(1,2,3,0.5)',
    'hsl(120 50% 50% / 0.5)',
    'currentColor',
    'var(--x)',
    'none',
    'red; background: url(https://evil.example)',
    'red } body {',
    'red /* comment */',
    'url(\\23 g)',
    'url(\\68ttps://evil.example)',
    '\\75 rl(#g)',
    'url(#a\\29 )',
    'url("a\nb")',
    'URL(data:image/svg+xml,<svg/>)',
    'red !important',
    'color-mix(in srgb, red 50%, blue)',
  ];
  const children = values.map((v, i) => el('rect', { x: String(i), fill: v, stroke: v }));
  const out = assertParity('paint values', el('svg', { viewBox: '0 0 100 100' }, children));
  assert.match(out, /<rect x="0" fill="url\(#g\)" stroke="url\(#g\)"\/>/, 'fragment url kept');
  assert.doesNotMatch(out, /<rect x="1" fill=/, 'unclosed url( dropped');
  assert.match(out, /<rect x="4" fill="#f80" stroke="#f80"\/>/, 'external url fallback keeps safe color');
  assert.match(out, /<rect x="5" fill="url\(data:image\/png;base64,AAAA\)" stroke="url\(data:image\/png;base64,AAAA\)"\/>/,
    'data:image url kept');
  assert.match(out, /<rect x="8" fill="URL\(#g\)" stroke="URL\(#g\)"\/>/, 'uppercase URL() kept verbatim');
  assert.match(out, /<rect x="15" fill="url\(#a\) red" stroke="url\(#a\) red"\/>/, 'paint fallback kept');
  assert.match(out, /<rect x="16" fill="red" stroke="red"\/>/);
  assert.match(out, /<rect x="17" fill="#abc" stroke="#abc"\/>/);
  assert.match(out, /<rect x="21" fill="#000000" stroke="#000000"\/>/, 'currentColor paint bakes to default black');
  assert.match(out, /<rect x="22" fill="var\(--x\)" stroke="var\(--x\)"\/>/);
  assert.match(out, /<rect x="23" fill="none" stroke="none"\/>/);
  assert.match(out, /<rect x="33" fill="red !important" stroke="red !important"\/>/, 'safe !important paint kept verbatim');
  assert.match(out, /<rect x="34" fill="color-mix\(in srgb, red 50%, blue\)" stroke="color-mix\(in srgb, red 50%, blue\)"\/>/);
  assert.doesNotMatch(out, /evil\.example|javascript:|data:image\/svg|expression/i);
  for (const dropped of [1, 2, 3, 6, 7, 9, 11, 12, 13, 24, 25, 26, 27, 28, 29, 30, 31, 32]) {
    assert.match(out, new RegExp(`<rect x="${dropped}"/>`), `unsafe paint value #${dropped} dropped`);
  }
});

test('currentColor baking: color option, default, inherited color, inline color, overrideColor', () => {
  const out = assertParity('currentColor option', el('svg', { viewBox: '0 0 24 24' }, [
    el('path', { d: 'M0 0', fill: 'currentColor', stroke: 'currentColor', style: 'color: currentColor; fill: currentColor' }),
  ]), { color: '#123456' },
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" color="#123456">'
    + '<path d="M0 0" fill="#123456" stroke="#123456" style="color: #123456; fill: #123456"/></svg>');
  assert.doesNotMatch(out, /currentColor/i);
  assertParity('currentColor default', el('svg', { viewBox: '0 0 24 24' }, [
    el('g', { fill: 'currentColor' }, [el('path', { d: 'M0 0', stroke: 'currentColor' })]),
  ]), {}, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">'
    + '<g fill="#000000"><path d="M0 0" stroke="#000000"/></g></svg>');
  assertParity('inherited color attr', el('svg', { viewBox: '0 0 24 24' }, [
    el('g', { color: 'rgb(1, 2, 3)' }, [el('path', { fill: 'currentColor' })]),
  ]), {}, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">'
    + '<g color="rgb(1, 2, 3)"><path fill="rgb(1, 2, 3)"/></g></svg>');
  assertParity('overrideColor', el('svg', { viewBox: '0 0 24 24', color: 'blue' }, [
    el('g', { color: 'green' }, [el('path', { fill: 'currentColor', stroke: 'currentColor' })]),
  ]), { overrideColor: '#ff0000' },
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" color="#ff0000" width="24" height="24">'
    + '<g color="green"><path fill="green" stroke="green"/></g></svg>');
  assertParity('color option with root own color', el('svg', { viewBox: '0 0 24 24', color: 'green' }, [
    el('path', { fill: 'currentColor' }),
  ]), { color: '#123456' },
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" color="green" width="24" height="24">'
    + '<path fill="green"/></svg>');
  assertParity('color currentColor treated as none', el('svg', { viewBox: '0 0 24 24' }, [
    el('path', { fill: 'currentColor' }),
  ]), { color: 'currentColor' },
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">'
    + '<path fill="#000000"/></svg>');
});

test('currentColor inside var fallback, url fragments, and quoted strings', () => {
  const out = assertParity('bake quirks', el('svg', { viewBox: '0 0 10 10' }, [
    el('rect', { fill: 'var(--missing, currentColor)' }),
    el('rect', { fill: 'url(#currentColor) currentColor' }),
    el('rect', { stroke: 'currentColor' }),
  ]), { color: '#abcdef' });
  assert.match(out, /<rect fill="var\(--missing, #abcdef\)"\/>/, 'var() fallback currentColor baked');
  assert.match(out, /<rect fill="url\(#currentColor\) #abcdef"\/>/, 'fragment id preserved, standalone token baked');
  assert.match(out, /<rect stroke="#abcdef"\/>/);
  assert.doesNotMatch(out, /var\(--#abcdef|#abcdefabcdef|fill="#abcdefabcdef"/);
});

test('paint alpha split: rgba/hsla/hex alpha on currentColor and resolved paints', () => {
  const out = assertParity('alpha split', el('svg', { viewBox: '0 0 10 10' }, [
    el('path', { fill: 'currentColor' }),
    el('path', { fill: 'currentColor', 'fill-opacity': '0.5' }),
    el('g', { style: 'opacity: 0.8' }, [el('path', { fill: 'currentColor', stroke: 'currentColor' })]),
  ]), { color: 'rgba(255, 0, 0, 0.5)' });
  assert.match(out, /<path fill="rgb\(255, 0, 0\)" fill-opacity="0\.5"\/>/, 'rgba split into opaque rgb + opacity attr');
  assert.match(out, /fill-opacity="0\.5"/);
  assert.doesNotMatch(out, /fill="rgba\(/);
  const hsl = assertParity('hsl alpha', el('svg', { viewBox: '0 0 10 10' }, [
    el('path', { fill: 'currentColor', stroke: 'currentColor' }),
  ]), { color: 'hsla(120, 100%, 25%, 0.5)' });
  assert.match(hsl, /<path fill="rgb\(0, 128, 0\)" stroke="rgb\(0, 128, 0\)" fill-opacity="0\.5" stroke-opacity="0\.5"\/>/);
  const hex = assertParity('hex alpha', el('svg', { viewBox: '0 0 10 10' }, [
    el('path', { fill: 'currentColor' }),
  ]), { color: '#ff000080' });
  assert.match(hex, /<path fill="#ff0000" fill-opacity="0\.502"\/>/, 'hex alpha split with 2-decimal opacity');
});

test('paint alpha split: U+2028/U+2029 in rgba/hsla body keeps the color verbatim', () => {
  const path = el('path', { d: 'M0 0' });
  const root = el('svg', { viewBox: '0 0 10 10' }, [path]);
  const out = assertParity('u2028 resolved alpha', root, {
    resolveStyle: new Map([[path, {
      fill: 'rgba(10, 20, 30, 0.5\u2028)',
      stroke: 'hsla(120, 100%, 25%, 0.5\u2029)',
    }]]),
  });
  assert.doesNotMatch(out, /fill-opacity|stroke-opacity/);
  assert.match(out, /fill="rgba\(10, 20, 30, 0\.5\u2028\)"/, 'U+2028 color kept verbatim');
  const optOut = assertParity('u2028 color option', el('svg', { viewBox: '0 0 10 10' }, [
    el('path', { fill: 'currentColor' }),
  ]), { color: 'rgba(10, 20, 30, 0.5\u2028)' });
  assert.doesNotMatch(optOut, /fill-opacity/);
  assert.match(optOut, /fill="rgba\(10, 20, 30, 0\.5\u2028\)"/);
});

// ---------- resolveStyle (StyleRows / CustomRows) ----------

test('resolved style rows bake presentation attributes and overrides', () => {
  const path = el('path', { d: 'M0 0', fill: 'blue', stroke: 'red' });
  const rect = el('rect', { width: '2', height: '2' });
  const root = el('svg', { viewBox: '0 0 10 10' }, [path, rect]);
  const resolveStyle = new Map([
    [root, { color: '#222222' }],
    [path, { fill: '#00ff00', stroke: 'url(#g)', opacity: 0.5, 'font-size': '12px' }],
    [rect, {
      'font-family': '"Segoe UI", Arial, sans-serif',
      'stroke-width': '3',
      'stroke-dasharray': '2 2',
      'text-anchor': 'middle',
      visibility: 'hidden',
      'fill-rule': 'evenodd',
      'display': 'inline',
      'overflow': 'visible',
      'pointer-events': 'none',
    }],
  ]);
  assertParity('resolved styles', root, { resolveStyle },
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" color="#222222" width="10" height="10">'
    + '<path d="M0 0" fill="#00ff00" stroke="url(#g)" opacity="0.5" font-size="12px"/>'
    + '<rect width="2" height="2" stroke-width="3" font-family="&quot;Segoe UI&quot;, Arial, sans-serif" '
    + 'text-anchor="middle" stroke-dasharray="2 2" fill-rule="evenodd" visibility="hidden" '
    + 'pointer-events="none" display="inline" overflow="visible"/></svg>');
});

test('resolved style fill currentColor + var resolution from customProps and inline customs', () => {
  const path = el('path', { d: 'M0 0', style: 'fill: var(--paper)' });
  const rect = el('rect', { width: '1', style: '--local: #101010' });
  const use = el('use', { href: '#x' });
  const root = el('svg', { viewBox: '0 0 10 10' }, [path, rect, use]);
  const resolveStyle = new Map([
    [path, { fill: 'var(--paper)', color: 'var(--ink, #333)' }],
    [rect, { stroke: 'var(--local)', color: '#ff0000' }],
    [use, { color: '#00aa00' }],
  ]);
  assertParity('var resolved', root, {
    resolveStyle,
    customProps: { '--paper': '#f3ead8', '--ink': '#222' },
  },
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10">'
    + '<path d="M0 0" fill="#f3ead8" color="#222"/>'
    + '<rect width="1" stroke="#101010" color="#ff0000" style="--local: #101010"/>'
    + '<use href="#x" color="#00aa00"/></svg>');
});

test('resolved styles: strict var props, opacity family, keyword/url bake', () => {
  const a = el('rect', { width: '1' });
  const b = el('rect', { width: '2' });
  const root = el('svg', { viewBox: '0 0 10 10' }, [a, b]);
  const resolveStyle = new Map([
    [a, {
      'stroke-width': 'var(--w)',
      'vector-effect': 'var(--ve, non-scaling-stroke)',
      'stroke-linecap': 'round',
      'opacity': 'var(--o, 0.75)',
      'clip-path': 'url(#clip)',
      'mask': 'url(https://evil.example/m.svg)',
      'filter': 'url(#f)',
      'cursor': 'pointer',
      'mix-blend-mode': 'multiply',
    }],
    [b, {
      'fill': 'url(https://evil.example/x) #f80',
      'stroke': 'url(#grad)',
      'opacity': '50%',
    }],
  ]);
  assertParity('strict var', root, {
    resolveStyle,
    customProps: { '--w': '4', '--o': '0.5' },
  },
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10">'
    + '<rect width="1" opacity="0.5" stroke-width="4" stroke-linecap="round" '
    + 'vector-effect="non-scaling-stroke" mix-blend-mode="multiply" clip-path="url(#clip)" '
    + 'filter="url(#f)" cursor="pointer"/>'
    + '<rect width="2" fill="#f80" stroke="url(#grad)" opacity="0.5"/></svg>');
});

test('resolved styles with only custom props are dropped (normalizeResolved quirk)', () => {
  const path = el('path', { d: 'M0 0', fill: 'var(--x)' });
  const root = el('svg', { viewBox: '0 0 10 10' }, [path]);
  const resolveStyle = new Map([
    [path, { '--x': '#ff0000' }],
  ]);
  assertParity('custom-only resolved', root, { resolveStyle },
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10">'
    + '<path d="M0 0" fill="var(--x)"/></svg>');
});

test('resolved custom props with invalid names are dropped host-side', () => {
  const path = el('path', { d: 'M0 0', fill: 'red' });
  const root = el('svg', { viewBox: '0 0 10 10' }, [path]);
  const resolveStyle = new Map([[path, {
    fill: 'red',
    '--': 'ignored',
    '--bad name': 'ignored',
    '--x': '#0f0',
  }]]);
  assertParity('invalid resolved custom names', root, { resolveStyle },
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10">'
    + '<path d="M0 0" fill="red"/></svg>');
});

test('resolved style inline-supplies-paint skip, inline→attribute fold, wide keywords', () => {
  const a = el('path', { fill: 'blue', 'stroke-width': '9', style: 'fill: red; stroke-width: 2' });
  const b = el('path', { fill: 'blue', style: 'fill: var(--missing); stroke-width: var(--w, 5)' });
  const c = el('path', { fill: 'url(#grad)', style: 'fill: currentColor' });
  const d = el('path', { fill: 'blue', style: 'fill: inherit' });
  const e = el('path', { fill: 'blue', style: 'fill: rgba(0, 128, 0, 0.5)' });
  const root = el('svg', { viewBox: '0 0 10 10' }, [a, b, c, d, e]);
  const resolveStyle = new Map([
    [a, { fill: 'red', 'stroke-width': '2' }],
    [c, { fill: 'url(#grad)' }],
  ]);
  assertParity('inline fold', root, { resolveStyle, customProps: { '--w': '4' } },
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10">'
    + '<path fill="red" stroke-width="2"/>'
    + '<path fill="blue" style="fill: var(--missing); stroke-width: 4"/>'
    + '<path fill="url(#grad)"/>'
    + '<path fill="blue" style="fill: inherit"/>'
    + '<path fill="rgba(0, 128, 0, 0.5)" style="fill: rgba(0, 128, 0, 0.5)"/></svg>');
});

test('display:none / opacity:0 omission: inline omits, resolved display keeps attribute', () => {
  const a = el('g', { style: 'display: none' }, [el('rect', { width: '1' })]);
  const b = el('g', { style: 'opacity: 0' }, [el('rect', { width: '1' })]);
  const c = el('g', { style: 'display: var(--d)' }, [el('rect', { width: '1' })]);
  const d = el('g', { style: 'opacity: 50%' }, [el('rect', { width: '1' })]);
  const root = el('svg', { viewBox: '0 0 10 10' }, [a, b, c, d]);
  assertParity('omit inline', root, { customProps: { '--d': 'none' } },
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10">'
    + '<g style="opacity: 50%"><rect width="1"/></g></svg>');
  const e = el('g', {});
  const root2 = el('svg', { viewBox: '0 0 10 10' }, [e]);
  assertParity('resolved display none keeps attr', root2, { resolveStyle: new Map([[e, { display: 'none' }]]) },
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10">'
    + '<g display="none"/></svg>');
  const f = el('g', {});
  const root3 = el('svg', { viewBox: '0 0 10 10' }, [f]);
  assertParity('resolved opacity 0 omits', root3, { resolveStyle: new Map([[f, { opacity: 0 }]]) },
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10"/>');
});

test('custom property scope: ancestor inline customs inherit, own overrides, cycles, nested fallback', () => {
  assertParity('custom scope', el('svg', { viewBox: '0 0 10 10', style: '--ink: #111' }, [
    el('g', { style: '--ink: #222; --alt: var(--ink)' }, [
      el('path', { fill: 'var(--ink)', stroke: 'var(--alt)' }),
      el('path', { style: '--ink: #333', fill: 'var(--ink)', stroke: 'var(--missing, var(--alt))' }),
    ]),
    el('path', { fill: 'var(--loop, #abc)', stroke: 'var(--x, var(--y, var(--z)))' }),
    el('g', { style: '--a: var(--b); --b: var(--a)' }, [
      el('path', { fill: 'var(--a)', stroke: 'var(--b, #fff)' }),
    ]),
  ]), {},
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10" style="--ink: #111">'
    + '<g style="--ink: #222; --alt: var(--ink)">'
    + '<path fill="#222" stroke="#222"/><path fill="#333" stroke="#333" style="--ink: #333"/></g>'
    + '<path fill="var(--loop, #abc)" stroke="var(--x, var(--y, var(--z)))"/>'
    + '<g style="--a: var(--b); --b: var(--a)"><path fill="var(--a)" stroke="var(--b)"/></g></svg>');
});

test('style element: rules, var substitution, paint fallback rewrite, safety gates', () => {
  assertParity('style elem', el('svg', { viewBox: '0 0 10 10' }, [
    el('style', { type: 'text/css', style: '--paper: #f3ead8' }, [
      text(`.icon { fill: var(--paper); stroke: url(https://evil.example/x) #f80; }`),
      text(`text { font-family: "Segoe UI", Arial; }`),
    ]),
    el('style', {}, [text('.bad { background: url(https://evil.example/bg.png); }')]),
    el('style', {}, [text('.bad2 { behavior: url(#x); }')]),
    el('style', {}, [text('.bad3 { fill: expression(alert(1)); }')]),
    el('style', {}, [text('@import "evil.css";')]),
    el('style', {}, [text('.ok { fill: url(#grad); }')]),
    el('style', {}, [text('   ')]),
    el('style', {}, [text('.font { src: url(data:font/woff2;base64,AAAA); }')]),
  ]), { customProps: { '--paper': '#f3ead8' } },
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10">'
    + '<style type="text/css" style="--paper: #f3ead8">.icon { fill: #f3ead8; stroke: #f80; }'
    + 'text { font-family: "Segoe UI", Arial; }</style>'
    + '<style>.ok { fill: url(#grad); }</style><style></style>'
    + '<style>.font { src: url(data:font/woff2;base64,AAAA); }</style></svg>');
});

// ---------- nested viewport transform bake ----------

test('nested svg viewport transform bake: px, %, style size, preserveAspectRatio', () => {
  assertParity('nested px', el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { x: '10', y: '20', width: '50', height: '25', viewBox: '0 0 10 10', preserveAspectRatio: 'xMidYMid meet' }, [
      el('rect', { width: '5', height: '5' }),
    ]),
  ]), {},
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">'
    + '<svg width="50" height="25"><g transform="matrix(2.5 0 0 2.5 22.5 20)">'
    + '<g clip-path="none" overflow="hidden"><rect width="5" height="5"/></g></g></svg></svg>');
  assertParity('nested 100% + slice', el('svg', { viewBox: '0 0 100 50' }, [
    el('svg', { width: '100%', height: '100%', viewBox: '0 0 10 10', preserveAspectRatio: 'xMinYMax slice' }, [
      el('circle', { r: '3' }),
    ]),
  ]), {},
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50" width="100" height="50">'
    + '<svg width="100" height="50"><g transform="matrix(10 0 0 10 0 -50)">'
    + '<g clip-path="none" overflow="hidden"><circle r="3"/></g></g></svg></svg>');
  assertParity('nested none alignment', el('svg', { viewBox: '0 0 100 50' }, [
    el('svg', { width: '50', height: '50', viewBox: '0 0 10 20', preserveAspectRatio: 'none' }, [
      el('rect', { width: '1' }),
    ]),
  ]), {},
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50" width="100" height="50">'
    + '<svg width="50" height="50"><g transform="matrix(5 0 0 2.5 0 0)">'
    + '<g clip-path="none" overflow="hidden"><rect width="1"/></g></g></svg></svg>');
  assertParity('nested style px size', el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { style: 'width: 40px; height: 30px', viewBox: '0 0 10 10' }, [
      el('rect', { width: '2' }),
    ]),
  ]), {},
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">'
    + '<svg width="40" height="30"><g transform="matrix(3 0 0 3 5 0)">'
    + '<g clip-path="none" overflow="hidden"><rect width="2"/></g></g></svg></svg>');
  assertParity('nested style percent size', el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { style: 'width: 50%; height: 25%', viewBox: '0 0 10 10' }, [
      el('rect', { width: '2' }),
    ]),
  ]), {},
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">'
    + '<svg width="50" height="25"><g transform="matrix(2.5 0 0 2.5 12.5 0)">'
    + '<g clip-path="none" overflow="hidden"><rect width="2"/></g></g></svg></svg>');
  assertParity('nested viewBox-only size derives from viewBox', el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { viewBox: '0 0 20 10' }, [el('rect', { width: '2' })]),
  ]), {},
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">'
    + '<svg width="20" height="10"><g transform="matrix(1 0 0 1 0 0)">'
    + '<g clip-path="none" overflow="hidden"><rect width="2"/></g></g></svg></svg>');
  assertParity('nested single authored axis aspect-fills', el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { width: '40', viewBox: '0 0 20 10' }, [el('rect', { width: '2' })]),
  ]), {},
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">'
    + '<svg width="40" height="20"><g transform="matrix(2 0 0 2 0 0)">'
    + '<g clip-path="none" overflow="hidden"><rect width="2"/></g></g></svg></svg>');
  const unresolvable = assertParity('nested unresolvable size passes through', el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { width: 'auto', viewBox: '0 0 20 10' }, [el('rect', { width: '2' })]),
  ]));
  // `width: auto` is not a resolvable length, so the nested viewport falls
  // back to the viewBox-derived 20x10 size (identity matrix for 1:1 viewBox).
  assert.match(unresolvable, /<svg width="20" height="10"><g transform="matrix\(1 0 0 1 0 0\)">/);
  assertParity('nested empty inner gets no wrapper', el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { width: '10', height: '10', viewBox: '0 0 10 10' }),
  ]), {},
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">'
    + '<svg width="10" height="10"/></svg>');
  const zeroPercent = assertParity('nested zero percent rejects bake', el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { width: '0%', height: '50%', viewBox: '0 0 10 10' }, [el('rect', { width: '1' })]),
  ]));
  assert.match(zeroPercent, /<svg width="0%" height="50%" viewBox="0 0 10 10">/, 'zero-percent size keeps authored attrs');
  assert.doesNotMatch(zeroPercent, /matrix\(/, 'zero-percent viewport rejects bake');
});

test('nested viewport without root viewport size: only absolute px sizes bake', () => {
  assertParity('no root size', el('svg', {}, [
    el('svg', { width: '30', height: '20', viewBox: '0 0 10 10' }, [el('rect', { width: '1' })]),
    el('svg', { width: '50%', height: '50%', viewBox: '0 0 10 10' }, [el('rect', { width: '1' })]),
  ]), { width: 200 },
  '<svg xmlns="http://www.w3.org/2000/svg" width="200">'
    + '<svg width="30" height="20"><g transform="matrix(2 0 0 2 5 0)">'
    + '<g clip-path="none" overflow="hidden"><rect width="1"/></g></g></svg>'
    + '<svg width="10" height="10"><g transform="matrix(1 0 0 1 0 0)">'
    + '<g clip-path="none" overflow="hidden"><rect width="1"/></g></g></svg></svg>');
});

// ---------- use shadow color, nested viewport + paint state ----------

test('use element shadow color emission and suppression', () => {
  assertParity('use shadow', el('svg', { viewBox: '0 0 10 10' }, [
    el('use', { href: '#a', color: '#123456' }),
    el('use', { href: '#b', fill: 'currentColor' }),
    el('g', { color: '#abcdef' }, [el('use', { href: '#c' })]),
    el('use', { href: '#d', color: '#000000' }),
    el('use', { href: '#e', color: '#123456', style: 'color: #777' }),
  ]), { color: '#ff0000' },
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10" color="#ff0000">'
    + '<use href="#a" color="#123456"/><use href="#b" fill="#ff0000"/>'
    + '<g color="#abcdef"><use href="#c"/></g><use href="#d" color="#000000"/>'
    + '<use href="#e" color="#123456" style="color: #777"/></svg>');
});

test('root color attribute emission interactions with option color', () => {
  const root = el('svg', { viewBox: '0 0 10 10' }, [el('path', { fill: 'currentColor' })]);
  assertParity('root color emitted', root, { color: '#123456' },
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10" color="#123456">'
      + '<path fill="#123456"/></svg>');
  const root2 = el('svg', { viewBox: '0 0 10 10', style: 'color: #999' }, [el('path', { fill: 'currentColor' })]);
  assertParity('root inline color suppresses color attr', root2, { color: '#123456' },
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10" style="color: #999">'
      + '<path fill="#999"/></svg>');
  const root3 = el('svg', { viewBox: '0 0 10 10' }, [el('path', { fill: 'currentColor' })]);
  assertParity('root resolved color suppresses color attr', root3, {
    color: '#123456',
    resolveStyle: new Map([[root3, { color: '#888' }]]),
  },
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" color="#888" width="10" height="10">'
    + '<path fill="#888"/></svg>');
});

// ---------- attribute canonical casing + ancestor scope ----------

test('requiredExtensions attribute canonicalization parity', () => {
  const out = assertRustParity('requiredExtensions casing', el('svg', { viewBox: '0 0 10 10' }, [
    el('g', { requiredextensions: 'x' }),
    el('g', { requiredExtensions: 'y' }),
    el('g', { REQUIREDEXTENSIONS: 'z' }),
    el('g', { requiredfeatures: 'w' }),
  ]));
  assert.match(out, /<g requiredExtensions="x"\/>/);
  assert.match(out, /<g requiredExtensions="y"\/>/);
  assert.match(out, /<g requiredExtensions="z"\/>/);
  assert.match(out, /<g requiredFeatures="w"\/>/);
  assert.doesNotMatch(out, /requireExtensions/);
});

test('ancestor inline custom props join the boot scope for option color var()', () => {
  const make = () => {
    const parent = el('div', { style: '--brand: #654321; --ink: #111' });
    const root = el('svg', { viewBox: '0 0 10 10' }, [
      el('path', { fill: 'currentColor' }),
      el('path', { fill: 'var(--brand)', stroke: 'var(--ink)' }),
    ]);
    root.parentNode = parent;
    return root;
  };
  const out = assertParity('ancestor custom scope', make(), { color: 'var(--brand)' });
  assert.match(out, /color="#654321"/);
  assert.match(out, /fill="var\(--brand\)"|fill="#654321"/);
  const out2 = assertParity('ancestor custom scope + customProps', make(), {
    color: 'var(--brand)',
    customProps: { '--brand': '#abcdef' },
  });
  assert.match(out2, /color="#abcdef"/);
});

// ---------- ECMAScript Number#toString parity ----------

test('number formatting parity around 2^52, integer digits and half-even ties', () => {
  const out = assertRustParity('large fractional viewBox dims', el('svg', {
    viewBox: '0 0 486399567867.1669 890441916552.8015',
  }));
  assert.match(out, /width="486399567867\.1669" height="890441916552\.8015"/);
  const bigInt = assertRustParity('integers above 2^53 use shortest round-trip digits', el('svg', {
    viewBox: '0 0 815923816990107264 407961908495053504',
  }));
  assert.match(bigInt, /width="815923816990107300" height="407961908495053500"/);
  const tie = assertRustParity('half-even shortest-digit ties', el('svg', {
    viewBox: '0 0 1344264530367879.25 1344264530367880.25',
  }));
  assert.match(tie, /width="1344264530367879\.2" height="1344264530367880\.2"/);
  const exponent = assertRustParity('exponent boundary viewBox dims', el('svg', {
    viewBox: '0 0 1e21 1e20',
  }));
  assert.match(exponent, /width="1e\+21" height="100000000000000000000"/);
  const matrix = assertRustParity('nested viewport matrix scale formatting', el('svg', {
    viewBox: '0 0 100 100',
  }, [
    el('svg', {
      width: '5449278080.426991',
      height: '5449278080.426991',
      viewBox: '0 0 1 1',
      preserveAspectRatio: 'none',
    }, [el('rect', { width: '1' })]),
  ]));
  assert.match(matrix, /matrix\(5449278080\.426991 0 0 5449278080\.426991 0 0\)/);
  const matrixTie = assertRustParity('nested viewport half-even tie matrix', el('svg', {
    viewBox: '0 0 100 100',
  }, [
    el('svg', {
      width: '1344264530367879.25',
      height: '1344264530367880.25',
      viewBox: '0 0 1 1',
      preserveAspectRatio: 'none',
    }, [el('rect')]),
  ]));
  assert.match(matrixTie, /matrix\(1344264530367879\.2 0 0 1344264530367880\.2 0 0\)/);
});
