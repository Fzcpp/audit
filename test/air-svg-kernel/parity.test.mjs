/**
 * M202 parity harness: Rust `crates/audit-svg-kernel` (`air_svg_*` wasm ABI
 * + SVG1 codec + serializer) vs JS `src/air-svg/serialize.mjs`
 * `serializeSvgNode`.
 *
 * Every case packs the same duck-typed VNode tree + options into an SVG1
 * word stream (`packSvg1`), runs the committed wasm artifact, and asserts
 * the output is byte-identical to `serializeSvgNode` on the same tree.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { serializeSvgNode } from '../../src/air-svg/serialize.mjs';
import { createSvgCoreAdapter } from '../../src/air-svg/index.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  el,
  text,
  comment,
  chain,
  packSvg1,
  oracleSerialize,
} from './svg1-pack.mjs';
import { runRust, STATUS_OK, SVG1_ERROR } from './svg-kernel-wasm.mjs';

const encoder = new TextEncoder();
const coreBytes = readFileSync(new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url));
const unifiedCore = loadCoreWasm({
  wasmBytes: new Uint8Array(coreBytes.buffer, coreBytes.byteOffset, coreBytes.byteLength).slice(),
  abi: 2,
});
const svgCoreAdapter = createSvgCoreAdapter({ core: unifiedCore });

function assertParity(name, rootOrFactory, options = {}) {
  const root = typeof rootOrFactory === 'function' ? rootOrFactory() : rootOrFactory;
  chain(root);
  const words = packSvg1(root, options);
  const rust = runRust(words);
  assert.equal(rust.setStatus, STATUS_OK, `${name}: set_input status`);
  assert.equal(rust.serializeStatus, STATUS_OK, `${name}: serialize status`);
  const expected = oracleSerialize(root, options);
  const expectedBytes = encoder.encode(expected);
  assert.deepEqual(
    Array.from(rust.bytes),
    Array.from(expectedBytes),
    `${name}: byte parity\nRUST: ${rust.text}\nJS:   ${expected}`,
  );
  // Production adapter (unified core ABI v2 air_svg_* + production packer)
  // must produce the identical bytes as the JS oracle for the same tree.
  const viaAdapter = svgCoreAdapter.serializeSvgNode(root, options);
  assert.equal(viaAdapter, expected, `${name}: adapter byte parity`);
  return rust.text;
}

// Standalone-kernel parity for fixes landed after the unified-core dist-v2/v3
// snapshots were built (attribute canonical casing, ECMAScript
// Number#toString edge formatting): asserts the committed
// `dist/audit_svg_kernel.wasm` against the JS oracle; the adapter assertion
// catches up when audit-core rebuilds its embedded snapshot.
function assertRustParity(name, rootOrFactory, options = {}) {
  const root = typeof rootOrFactory === 'function' ? rootOrFactory() : rootOrFactory;
  chain(root);
  const words = packSvg1(root, options);
  const rust = runRust(words);
  assert.equal(rust.setStatus, STATUS_OK, `${name}: set_input status`);
  assert.equal(rust.serializeStatus, STATUS_OK, `${name}: serialize status`);
  const expected = oracleSerialize(root, options);
  assert.deepEqual(
    Array.from(rust.bytes),
    Array.from(encoder.encode(expected)),
    `${name}: byte parity\nRUST: ${rust.text}\nJS:   ${expected}`,
  );
  return rust.text;
}

// ---------- basic structure ----------

test('basic svg: xmlns, viewBox derived size, nested elements, comments dropped', () => {
  const out = assertParity('basic', () => el('svg', { viewBox: '0 0 24 24' }, [
    comment('drop me'),
    el('path', { d: 'M1 2L3 4', fill: 'red' }),
    el('g', { fill: 'none' }, [
      el('circle', { cx: '5', cy: '5', r: '4' }),
    ]),
  ]));
  assert.match(out, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(out, /viewBox="0 0 24 24"/);
  assert.match(out, /width="24" height="24"/);
  assert.doesNotMatch(out, /drop me/);
});

test('width/height options: numbers, strings, px, percent; override and derivation', () => {
  assertParity('width number + height string', el('svg', { viewBox: '0 0 24 12' }, [
    el('rect', { width: '4', height: '4' }),
  ]), { width: 48, height: '100%' });
  assertParity('width px string', el('svg', {}), { width: '32px', height: '16px' });
  assertParity('authored width/height kept when no options', el('svg', { width: '10', height: '10', viewBox: '0 0 24 12' }, [
    el('rect', { width: '4', height: '4' }),
  ]));
  assertParity('inline root width/height dropped when option overrides', el('svg', {
    viewBox: '0 0 24 24',
    style: 'width: 10px; height: 10px; fill: red',
  }), { width: 48 });
});

test('camelCase canonicalization for tags/attributes and extras', () => {
  assertParity('canonical casing', () => el('svg', { viewbox: '0 0 24 24', preserveaspectratio: 'xMidYMid meet' }, [
    el('linearGradient', { id: 'g', gradientunits: 'userSpaceOnUse' }, [
      el('stop', { offset: '50%', 'stop-color': '#f00' }),
    ]),
    el('meshgradient', { id: 'm' }),
    el('solidcolor', { 'solid-color': 'red' }),
    el('hatchpath', { d: 'M0 0' }),
    el('feGaussianBlur', { stddeviation: '2' }),
    el('clipPath', { id: 'c' }),
  ]));
});

test('text and attribute escaping + XML-safe filtering', () => {
  assertParity('escaping', el('svg', { viewBox: '0 0 10 10', 'data-x': 'a "b" & <c>' }, [
    el('text', { x: '1', y: '2' }, [text('a < b & "c" > d')]),
    el('text', {}, [text('line\u0001break\u0000\u000b\u007f\uFFFE\uFDD0 end')]),
    el('text', {}, [text('ok \u00a0 \u2028 emoji \u{1F600}')]),
  ]));
});

test('unicode astral noncharacters are dropped from text/attrs', () => {
  // U+1FFFE is an XML noncharacter; U+1F600 is valid.
  assertParity('astral', el('svg', { viewBox: '0 0 10 10', 'data-a': 'x\u{1FFFE}y\u{1F600}' }, [
    el('text', {}, [text('a\u{1FFFE}b\u{1FFFF}c\u{1F600}')]),
  ]));
});

// ---------- tag/attr filtering ----------

test('drop tags with subtrees (script/SMIL/foreignObject/embedding)', () => {
  assertParity('drops', el('svg', { viewBox: '0 0 24 24' }, [
    el('script', {}, [text('alert(1)')]),
    el('animate', { attributeName: 'x', values: '0;1' }),
    el('set', { attributeName: 'y' }),
    el('animateTransform', { attributeName: 'transform' }),
    el('foreignObject', { width: '10' }, [el('div', {}, [text('hi')])]),
    el('iframe', { src: 'https://example.com' }),
    el('circle', { r: '4' }, [el('set', { attributeName: 'y' })]),
    el('unknownTag', { x: '1' }, [text('gone')]),
  ]));
});

test('attribute filtering: events, xml:base, xmlns, namespaces, URLs, invalid names', () => {
  assertParity('attrs', el('svg', {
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
});

test('xlink:href on a descendant adds xmlns:xlink to the root', () => {
  const out = assertParity('xlink', el('svg', { viewBox: '0 0 10 10' }, [
    el('use', { 'xlink:href': '#legacy' }),
  ]));
  assert.match(out, /xmlns:xlink="http:\/\/www\.w3\.org\/1999\/xlink"/);
});

test('duplicate/case-colliding attribute names: first occurrence wins', () => {
  const node = el('svg', { viewBox: '0 0 10 10' });
  node._attrs = new Map([['fill', 'red'], ['FILL', 'blue'], ['viewbox', '0 0 1 1'], ['viewBox', '0 0 2 2']]);
  assertParity('dup attrs', node);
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
  assertParity('inline decls', el('svg', { viewBox: '0 0 10 10' }, [
    el('path', {
      d: 'M0 0',
      style: 'opacity: 0.5; stroke-width: 2; fill: red !important; --paper: #f3ead8; color: var(--paper); ',
    }),
    el('path', { d: 'M1 1', style: 'fill: url(javascript:alert(1)); stroke: url(#ok); badProp: 1; behavior: x' }),
    el('path', { d: 'M2 2', style: 'stroke: url(https://evil.example/x) #f80; fill: url(#ok) red' }),
    el('path', { d: 'M3 3', style: 'fill: expression(alert(1)); stroke: /* c */ red' }),
    el('path', { d: 'M4 4', style: 'fill: red; background: url(data:image/png;base64,AAAA); cursor: url(#c)' }),
  ]));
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
  assertParity('paint values', el('svg', { viewBox: '0 0 100 100' }, children));
});

test('currentColor baking: color option, default, inherited color, inline color, overrideColor', () => {
  assertParity('currentColor option', el('svg', { viewBox: '0 0 24 24' }, [
    el('path', { d: 'M0 0', fill: 'currentColor', stroke: 'currentColor', style: 'color: currentColor; fill: currentColor' }),
  ]), { color: '#123456' });
  assertParity('currentColor default', el('svg', { viewBox: '0 0 24 24' }, [
    el('g', { fill: 'currentColor' }, [el('path', { d: 'M0 0', stroke: 'currentColor' })]),
  ]));
  assertParity('inherited color attr', el('svg', { viewBox: '0 0 24 24' }, [
    el('g', { color: 'rgb(1, 2, 3)' }, [el('path', { fill: 'currentColor' })]),
  ]));
  assertParity('overrideColor', el('svg', { viewBox: '0 0 24 24', color: 'blue' }, [
    el('g', { color: 'green' }, [el('path', { fill: 'currentColor', stroke: 'currentColor' })]),
  ]), { overrideColor: '#ff0000' });
  assertParity('color option with root own color', el('svg', { viewBox: '0 0 24 24', color: 'green' }, [
    el('path', { fill: 'currentColor' }),
  ]), { color: '#123456' });
  assertParity('color currentColor treated as none', el('svg', { viewBox: '0 0 24 24' }, [
    el('path', { fill: 'currentColor' }),
  ]), { color: 'currentColor' });
});

test('currentColor inside var fallback, url fragments, and quoted strings', () => {
  assertParity('bake quirks', el('svg', { viewBox: '0 0 10 10' }, [
    el('rect', { fill: 'var(--missing, currentColor)' }),
    el('rect', { fill: 'url(#currentColor) currentColor' }),
    el('rect', { stroke: 'currentColor' }),
  ]), { color: '#abcdef' });
});

test('paint alpha split: rgba/hsla/hex alpha on currentColor and resolved paints', () => {
  assertParity('alpha split', el('svg', { viewBox: '0 0 10 10' }, [
    el('path', { fill: 'currentColor' }),
    el('path', { fill: 'currentColor', 'fill-opacity': '0.5' }),
    el('g', { style: 'opacity: 0.8' }, [el('path', { fill: 'currentColor', stroke: 'currentColor' })]),
  ]), { color: 'rgba(255, 0, 0, 0.5)' });
  assertParity('hsl alpha', el('svg', { viewBox: '0 0 10 10' }, [
    el('path', { fill: 'currentColor', stroke: 'currentColor' }),
  ]), { color: 'hsla(120, 100%, 25%, 0.5)' });
  assertParity('hex alpha', el('svg', { viewBox: '0 0 10 10' }, [
    el('path', { fill: 'currentColor' }),
  ]), { color: '#ff000080' });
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
  const optOut = assertParity('u2028 color option', el('svg', { viewBox: '0 0 10 10' }, [
    el('path', { fill: 'currentColor' }),
  ]), { color: 'rgba(10, 20, 30, 0.5\u2028)' });
  assert.doesNotMatch(optOut, /fill-opacity/);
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
  assertParity('resolved styles', root, { resolveStyle });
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
  });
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
  });
});

test('resolved styles with only custom props are dropped (normalizeResolved quirk)', () => {
  const path = el('path', { d: 'M0 0', fill: 'var(--x)' });
  const root = el('svg', { viewBox: '0 0 10 10' }, [path]);
  const resolveStyle = new Map([
    [path, { '--x': '#ff0000' }],
  ]);
  assertParity('custom-only resolved', root, { resolveStyle });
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
  assertParity('invalid resolved custom names', root, { resolveStyle });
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
  assertParity('inline fold', root, { resolveStyle, customProps: { '--w': '4' } });
});

test('display:none / opacity:0 omission: inline omits, resolved display keeps attribute', () => {
  const a = el('g', { style: 'display: none' }, [el('rect', { width: '1' })]);
  const b = el('g', { style: 'opacity: 0' }, [el('rect', { width: '1' })]);
  const c = el('g', { style: 'display: var(--d)' }, [el('rect', { width: '1' })]);
  const d = el('g', { style: 'opacity: 50%' }, [el('rect', { width: '1' })]);
  const root = el('svg', { viewBox: '0 0 10 10' }, [a, b, c, d]);
  assertParity('omit inline', root, { customProps: { '--d': 'none' } });
  const e = el('g', {});
  const root2 = el('svg', { viewBox: '0 0 10 10' }, [e]);
  assertParity('resolved display none keeps attr', root2, { resolveStyle: new Map([[e, { display: 'none' }]]) });
  const f = el('g', {});
  const root3 = el('svg', { viewBox: '0 0 10 10' }, [f]);
  assertParity('resolved opacity 0 omits', root3, { resolveStyle: new Map([[f, { opacity: 0 }]]) });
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
  ]));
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
  ]), { customProps: { '--paper': '#f3ead8' } });
});

// ---------- nested viewport transform bake ----------

test('nested svg viewport transform bake: px, %, style size, preserveAspectRatio', () => {
  assertParity('nested px', el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { x: '10', y: '20', width: '50', height: '25', viewBox: '0 0 10 10', preserveAspectRatio: 'xMidYMid meet' }, [
      el('rect', { width: '5', height: '5' }),
    ]),
  ]));
  assertParity('nested 100% + slice', el('svg', { viewBox: '0 0 100 50' }, [
    el('svg', { width: '100%', height: '100%', viewBox: '0 0 10 10', preserveAspectRatio: 'xMinYMax slice' }, [
      el('circle', { r: '3' }),
    ]),
  ]));
  assertParity('nested none alignment', el('svg', { viewBox: '0 0 100 50' }, [
    el('svg', { width: '50', height: '50', viewBox: '0 0 10 20', preserveAspectRatio: 'none' }, [
      el('rect', { width: '1' }),
    ]),
  ]));
  assertParity('nested style px size', el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { style: 'width: 40px; height: 30px', viewBox: '0 0 10 10' }, [
      el('rect', { width: '2' }),
    ]),
  ]));
  assertParity('nested style percent size', el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { style: 'width: 50%; height: 25%', viewBox: '0 0 10 10' }, [
      el('rect', { width: '2' }),
    ]),
  ]));
  assertParity('nested viewBox-only size derives from viewBox', el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { viewBox: '0 0 20 10' }, [el('rect', { width: '2' })]),
  ]));
  assertParity('nested single authored axis aspect-fills', el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { width: '40', viewBox: '0 0 20 10' }, [el('rect', { width: '2' })]),
  ]));
  assertParity('nested unresolvable size passes through', el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { width: 'auto', viewBox: '0 0 20 10' }, [el('rect', { width: '2' })]),
  ]));
  assertParity('nested empty inner gets no wrapper', el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { width: '10', height: '10', viewBox: '0 0 10 10' }),
  ]));
  assertParity('nested zero percent rejects bake', el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { width: '0%', height: '50%', viewBox: '0 0 10 10' }, [el('rect', { width: '1' })]),
  ]));
});

test('nested viewport without root viewport size: only absolute px sizes bake', () => {
  assertParity('no root size', el('svg', {}, [
    el('svg', { width: '30', height: '20', viewBox: '0 0 10 10' }, [el('rect', { width: '1' })]),
    el('svg', { width: '50%', height: '50%', viewBox: '0 0 10 10' }, [el('rect', { width: '1' })]),
  ]), { width: 200 });
});

// ---------- use shadow color, nested viewport + paint state ----------

test('use element shadow color emission and suppression', () => {
  assertParity('use shadow', el('svg', { viewBox: '0 0 10 10' }, [
    el('use', { href: '#a', color: '#123456' }),
    el('use', { href: '#b', fill: 'currentColor' }),
    el('g', { color: '#abcdef' }, [el('use', { href: '#c' })]),
    el('use', { href: '#d', color: '#000000' }),
    el('use', { href: '#e', color: '#123456', style: 'color: #777' }),
  ]), { color: '#ff0000' });
});

test('root color attribute emission interactions with option color', () => {
  const root = el('svg', { viewBox: '0 0 10 10' }, [el('path', { fill: 'currentColor' })]);
  assertParity('root color emitted', root, { color: '#123456' });
  const root2 = el('svg', { viewBox: '0 0 10 10', style: 'color: #999' }, [el('path', { fill: 'currentColor' })]);
  assertParity('root inline color suppresses color attr', root2, { color: '#123456' });
  const root3 = el('svg', { viewBox: '0 0 10 10' }, [el('path', { fill: 'currentColor' })]);
  assertParity('root resolved color suppresses color attr', root3, {
    color: '#123456',
    resolveStyle: new Map([[root3, { color: '#888' }]]),
  });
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
