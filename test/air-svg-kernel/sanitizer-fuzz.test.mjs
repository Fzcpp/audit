/**
 * M202 sanitizer fuzz: deterministic PRNG corpus of hostile attribute /
 * inline-style / style-element / resolveStyle values. Every iteration runs the
 * same tree through two independent SVG1 input encodings — the test-side
 * packer (`./svg1-pack.mjs`) into the raw `air_svg_serialize` session, and the
 * production packer through `svg-core-adapter.mjs` — and requires
 * byte-identical output, and the emitted tags must never carry event
 * attributes, script schemes, external URL targets, xml:base or dropped
 * elements.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createSvgCoreAdapter } from '../../src/air-svg/svg-core-adapter.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { el, text, comment, chain, packSvg1 } from './svg1-pack.mjs';
import { runRust, STATUS_OK } from './svg-kernel-wasm.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const coreBytes = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const unifiedCore = loadCoreWasm({
  wasmBytes: new Uint8Array(coreBytes.buffer, coreBytes.byteOffset, coreBytes.byteLength).slice(),
  abi: 5,
});
const svgCoreAdapter = createSvgCoreAdapter({ core: unifiedCore });

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FRAGMENTS = [
  '#grad', 'url(', 'url(#a)', 'url(#a b)', 'url(https://evil.example/x)',
  'url(data:image/png;base64,AAAA)', 'url(data:font/woff2;base64,AAAA)',
  'url(javascript:alert(1))', 'URL(#a)', 'url( #a', 'url("x")', "url('x')",
  'javascript:', 'java\nscript:', 'vbscript:', 'livescript:', 'JavaScript :',
  'expression(', 'expression (', '@import', '@import "x";',
  'image-set(', '-webkit-image-set(', 'image(', 'src(', 'type(image/png)',
  '"', "'", '\\', '\\\\', '\\75 rl(', '\\23 g', '\\29 ', '/*', '*/',
  ';', '{', '}', '=', '(', ')', ',', ' ', '\t', '\n', '\r', '\x0c',
  'currentColor', 'var(', 'var(--x)', 'var(--x, currentColor)',
  'var(--x, #f80)', 'var(--missing, var(--alt))', '--x', '--alt',
  'red', '#f80', '#12345678', 'rgba(1,2,3,0.5)', 'hsl(120 50% 50% / 0.5)',
  'rgb(1, 2, 3)', '1x', 'dppx', 'data:image/png;base64,AAAA',
  '<', '>', '\u0001', '\u000b', '\u007f', '\uFFFE', '\uFDD0', '\u{1FFFE}',
  'é', '中', '😀', '\u00a0', 'calc(', 'attr(', '!important',
  'none', 'inherit', 'initial', 'unset', 'red !important', 'width: 5px',
  'behavior:', '-moz-binding:', 'binding:', 'xml:base', 'xlink:href',
];

const TAG_POOL = [
  'svg', 'g', 'path', 'rect', 'text', 'tspan', 'defs', 'linearGradient',
  'radialGradient', 'stop', 'use', 'symbol', 'image', 'clipPath', 'mask',
  'filter', 'feGaussianBlur', 'meshgradient', 'solidcolor', 'hatchpath',
  'script', 'foreignObject', 'iframe', 'animate', 'set', 'animateTransform',
  'unknownTag', 'a', 'title', 'desc', 'style', 'switch', 'marker', 'pattern',
];

const ATTR_NAME_POOL = [
  'fill', 'stroke', 'color', 'opacity', 'fill-opacity', 'stroke-opacity',
  'stroke-width', 'stop-color', 'flood-color', 'lighting-color',
  'stroke-linecap', 'stroke-linejoin', 'vector-effect', 'paint-order',
  'visibility', 'display', 'overflow', 'clip-path', 'mask', 'filter',
  'cursor', 'font-family', 'font-size', 'font-weight', 'text-anchor',
  'd', 'id', 'x', 'y', 'width', 'height', 'r', 'cx', 'cy', 'offset',
  'href', 'xlink:href', 'src', 'action', 'poster', 'xml:lang', 'xml:space',
  'xml:id', 'xml:base', 'xmlns', 'xmlns:xlink', 'onclick', 'onload',
  'onmouseover', 'data-x', 'data-on', 'foo:bar', 'xlink:show', 'style',
  'viewBox', 'preserveAspectRatio', 'gradientUnits', 'stdDeviation',
  'bad name', '1bad', 'FILL', 'viewbox',
];

const STYLE_PROPS = [
  'fill', 'stroke', 'color', 'opacity', 'fill-opacity', 'stroke-opacity',
  'stroke-width', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap',
  'stroke-linejoin', 'stroke-miterlimit', 'vector-effect', 'display',
  'visibility', 'clip-path', 'mask', 'filter', 'cursor', 'pointer-events',
  'font-family', 'font-size', 'font-weight', 'text-anchor', 'paint-order',
  'text-decoration', 'mix-blend-mode', 'overflow', 'badProp', 'behavior',
  '-moz-binding', '--x', '--alt', '--paper',
];

const RESOLVED_PROPS = [
  'fill', 'stroke', 'color', 'opacity', 'fill-opacity', 'stroke-opacity',
  'stroke-width', 'stroke-dasharray', 'stroke-linejoin', 'stroke-linecap',
  'stroke-miterlimit', 'vector-effect', 'font-size', 'font-family',
  'font-weight', 'text-anchor', 'visibility', 'fill-rule', 'clip-rule',
  'display', 'overflow', 'clip-path', 'mask', 'filter', 'cursor',
  'pointer-events', 'mix-blend-mode', 'paint-order', 'text-decoration',
  'stop-color', 'stop-opacity', 'flood-color', 'flood-opacity',
];

function makeRand(seed) {
  const rnd = mulberry32(seed);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const chance = (p) => rnd() < p;
  const hostileValue = () => {
    const n = 1 + Math.floor(rnd() * 4);
    let out = '';
    for (let i = 0; i < n; i += 1) out += pick(FRAGMENTS);
    return out;
  };
  const safeText = () => {
    const parts = ['icon', 'HUD', 'x=1', 'a & b', '<tag>', '"q"', '\\n', '中', '😀', '\u0001', ' '];
    const n = 1 + Math.floor(rnd() * 3);
    let out = '';
    for (let i = 0; i < n; i += 1) out += pick(parts);
    return out;
  };
  const styleText = () => {
    const rules = [];
    const n = 1 + Math.floor(rnd() * 2);
    for (let i = 0; i < n; i += 1) {
      const prop = pick(STYLE_PROPS.filter((p) => !p.startsWith('--')));
      rules.push(`.c${i} { ${prop}: ${hostileValue()}; }`);
    }
    return rules.join('\n');
  };
  return { rnd, pick, chance, hostileValue, safeText, styleText };
}

function buildCase(rndApi, iter) {
  const { pick, chance, hostileValue, safeText, styleText } = rndApi;
  const resolveMap = new Map();
  let styleCount = 0;

  const makeChildren = (depth) => {
    const kids = [];
    const n = 1 + Math.floor(rndApi.rnd() * 3);
    for (let i = 0; i < n; i += 1) {
      const roll = rndApi.rnd();
      if (roll < 0.2) {
        kids.push(text(safeText()));
        continue;
      }
      if (roll < 0.28) {
        kids.push(comment('hidden comment'));
        continue;
      }
      const tag = pick(TAG_POOL);
      const attrs = {};
      const attrN = Math.floor(rndApi.rnd() * 4);
      for (let a = 0; a < attrN; a += 1) {
        const name = pick(ATTR_NAME_POOL);
        if (name === 'style') continue;
        let value;
        if (name === 'viewBox') value = pick(['0 0 10 10', '0 0 20 10', 'bogus', '']);
        else if (name === 'width' || name === 'height') value = pick(['10', '50%', '20px', 'auto', '0%', hostileValue()]);
        else if (name === 'preserveAspectRatio') value = pick(['xMidYMid meet', 'xMinYMax slice', 'none', 'defer xMaxYMin meet', 'bogus']);
        else if (name === 'x' || name === 'y') value = pick(['5', '-2', '10px', '50%', 'auto']);
        else value = hostileValue();
        attrs[name] = value;
      }
      if (chance(0.6)) {
        const decls = [];
        const dn = 1 + Math.floor(rndApi.rnd() * 3);
        for (let d = 0; d < dn; d += 1) {
          const prop = pick(STYLE_PROPS);
          decls.push(`${prop}: ${hostileValue()}${chance(0.2) ? ' !important' : ''}`);
        }
        attrs.style = decls.join('; ');
      }
      let children = [];
      if (tag === 'style') {
        children = [text(styleText())];
        if (chance(0.4)) attrs.style = `--x: ${hostileValue()}`;
      } else if (depth < 2) {
        children = makeChildren(depth + 1);
      }
      const node = el(tag, attrs, children);
      if (tag !== 'style' && chance(0.5)) {
        const resolved = {};
        const rn = 1 + Math.floor(rndApi.rnd() * 3);
        for (let r = 0; r < rn; r += 1) {
          const prop = pick(RESOLVED_PROPS);
          resolved[prop] = pick([
            hostileValue(),
            'currentColor',
            'var(--paper)',
            'var(--paper, #f80)',
            'var(--x)',
            'url(#g)',
            'url(https://evil.example/x) #f80',
            'rgba(10, 20, 30, 0.5)',
            '0.5',
            '50%',
            '"Segoe UI", Arial, sans-serif',
            'non-scaling-stroke',
            'evenodd',
            'none',
            'inline',
          ]);
        }
        if (chance(0.3)) resolved['--local'] = hostileValue();
        resolveMap.set(node, resolved);
        styleCount += 1;
      }
      kids.push(node);
    }
    return kids;
  };

  const rootAttrs = { viewBox: '0 0 24 24' };
  if (chance(0.4)) rootAttrs.class = 'root';
  if (chance(0.3)) rootAttrs.style = `--paper: #f3ead8; --ink: ${hostileValue()}`;
  const root = el('svg', rootAttrs, makeChildren(0));
  const options = {
    resolveStyle: resolveMap.size > 0 ? resolveMap : undefined,
    customProps: chance(0.5) ? { '--paper': '#f3ead8', '--alt': '#111' } : undefined,
  };
  const width = pick([null, 48, '100%', '32px']);
  const height = pick([null, 24, '50%']);
  if (width !== null) options.width = width;
  if (height !== null) options.height = height;
  const color = pick([null, '#123456', 'rgba(255, 0, 0, 0.5)', 'hsla(120, 100%, 25%, 0.5)', '#11223380', 'currentColor']);
  if (color !== null) options.color = color;
  if (chance(0.3)) {
    options.overrideColor = pick(['#ff0000', 'rgb(1, 2, 3)', 'rgba(0, 128, 0, 0.25)']);
  }
  return { root, options };
}

function tagStrings(markup) {
  // Escaped attribute values never contain raw '>' / '<' / '"', so the
  // tag-only slice is a sound place to assert attribute-level safety.
  return markup.match(/<[^>]*>/g) || [];
}

function stripCssCommentsForCheck(text) {
  // Approximate JS stripCssComments over serialized tags: double quotes are
  // XML attribute delimiters (inner quotes are &quot;), so only single
  // quotes act as CSS strings. Unclosed comments drop the rest, mirroring
  // the JS decoder the sanitizer verdict is based on.
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'") {
      const q = ch;
      out += ch;
      i += 1;
      while (i < text.length) {
        const c = text[i];
        out += c;
        if (c === '\\' && i + 1 < text.length) { out += text[i + 1]; i += 2; continue; }
        i += 1;
        if (c === q) break;
      }
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) break;
      i = close + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function assertSecurity(markup, iter) {
  const tags = tagStrings(markup);
  const joined = tags.join('\n');
  const uncommented = stripCssCommentsForCheck(joined);
  assert.doesNotMatch(joined, /\son[a-z]+\s*=/i, `iter ${iter}: event handler attribute`);
  // An attribute value must never start with a script scheme (the JS
  // isSafeUrlAttrValue / isSafeAttrValueClean probe check is ^-anchored).
  assert.doesNotMatch(
    joined,
    /="[\s\u0000-\u0020]*(?:javascript|vbscript|livescript)\s*:/i,
    `iter ${iter}: script scheme leading attribute value`,
  );
  assert.doesNotMatch(uncommented, /(?<!\\)expression\s*\(/i, `iter ${iter}: expression() in tag`);
  assert.doesNotMatch(uncommented, /(?<!\\)@import\b/i, `iter ${iter}: @import in tag`);
  assert.doesNotMatch(joined, /xml:base\s*=/i, `iter ${iter}: xml:base emitted`);
  assert.doesNotMatch(joined, /<\s*(?:script|foreignObject|iframe|animate|set|embed|object|form|input|audio|video)\b/i,
    `iter ${iter}: dropped element emitted`);
  assert.doesNotMatch(joined, /(?:href|src)\s*=\s*"(?![ \u0000-\u0020]*(?:#|data:image\/))/i,
    `iter ${iter}: external URL attribute`);
  assert.doesNotMatch(
    uncommented,
    /(?<![\w\\\u0080-\uFFFF-])url\(\s*['"]?\s*(?:https?:|javascript:|vbscript:|livescript:)/i,
    `iter ${iter}: external url() in attribute`,
  );
  const urlRe = /(?<![\w\\\u0080-\uFFFF-])url\(\s*([^)]*)/gi;
  let m;
  while ((m = urlRe.exec(uncommented)) !== null) {
    const target = m[1].trim().replace(/^["']|["']$/g, '').toLowerCase();
    if (target === '') continue;
    assert.ok(
      target.startsWith('#') || target.startsWith('data:image/') || target.startsWith('data:font/')
        || target.startsWith('data:application/font-') || target.startsWith('data:application/x-font-'),
      `iter ${iter}: unsafe url() target in tag: ${m[0]}`,
    );
  }
  // <style> text safety gates (comment-stripped to mirror the JS decode scan)
  const styleTextRe = /<style[^>]*>([\s\S]*?)<\/style>/g;
  while ((m = styleTextRe.exec(markup)) !== null) {
    const body = stripCssCommentsForCheck(m[1]);
    assert.doesNotMatch(body, /(?<!\\)@import\b/i, `iter ${iter}: @import in style`);
    assert.doesNotMatch(body, /(?<!\\)expression\s*\(/i, `iter ${iter}: expression in style`);
    assert.doesNotMatch(body, /(?<!\\)(?:javascript|vbscript|livescript)\s*:/i, `iter ${iter}: script scheme in style`);
    assert.doesNotMatch(
      body,
      /(?<![\w\\\u0080-\uFFFF-])url\(\s*['"]?\s*(?:https?:|\/\/)/i,
      `iter ${iter}: external url in style`,
    );
  }
}

test('sanitizer fuzz: 400 deterministic hostile trees stay byte-identical across input packers and safe', () => {
  const SEED = 0x5a6e2020;
  let totalBytes = 0;
  for (let iter = 0; iter < 400; iter += 1) {
    const rndApi = makeRand((SEED + iter * 7919) >>> 0);
    const { root, options } = buildCase(rndApi, iter);
    chain(root);
    let expected;
    try {
      expected = svgCoreAdapter.serializeSvgNode(root, options);
    } catch (err) {
      assert.fail(`iter ${iter}: production adapter threw: ${err && err.stack ? err.stack : err}`);
    }
    assert.match(expected, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, `iter ${iter}: root xmlns`);
    assert.match(expected, /(?:<\/svg>|\/>)$/, `iter ${iter}: svg root terminator`);
    let words;
    try {
      words = packSvg1(root, options);
    } catch (err) {
      assert.fail(`iter ${iter}: packSvg1 threw: ${err && err.stack ? err.stack : err}`);
    }
    const rust = runRust(words);
    assert.equal(rust.setStatus, STATUS_OK, `iter ${iter}: rust set_input status ${rust.setStatus}`);
    assert.equal(rust.serializeStatus, STATUS_OK, `iter ${iter}: rust serialize status ${rust.serializeStatus}`);
    const expectedBytes = encoder.encode(expected);
    if (rust.bytes.length !== expectedBytes.length) {
      assert.fail(
        `iter ${iter}: length mismatch rust=${rust.bytes.length} adapter=${expectedBytes.length}\n`
        + `RUST: ${decoder.decode(rust.bytes)}\nADAPTER: ${expected}`,
      );
    }
    for (let i = 0; i < expectedBytes.length; i += 1) {
      if (rust.bytes[i] !== expectedBytes[i]) {
        assert.fail(
          `iter ${iter}: byte ${i} mismatch\nRUST: ${decoder.decode(rust.bytes)}\nADAPTER: ${expected}`,
        );
      }
    }
    assertSecurity(expected, iter);
    totalBytes += expectedBytes.length;
  }
  assert.ok(totalBytes > 40000, `fuzz corpus exercised ${totalBytes} output bytes`);
});

test('sanitizer fuzz: targeted paint/url adapter corpus stays in lockstep', () => {
  const SEED = 0x0c55a11;
  const rnd = mulberry32(SEED);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const props = ['fill', 'stroke', 'clip-path', 'mask', 'filter', 'cursor', 'marker-start'];
  for (let iter = 0; iter < 60; iter += 1) {
    const kids = [];
    for (let i = 0; i < 8; i += 1) {
      const n = 1 + Math.floor(rnd() * 5);
      let value = '';
      for (let k = 0; k < n; k += 1) value += pick(FRAGMENTS);
      const prop = pick(props);
      const attrs = { [prop]: value };
      if (rnd() < 0.5) attrs.style = `${prop}: ${value}`;
      kids.push(el('path', attrs));
    }
    const root = el('svg', { viewBox: '0 0 8 8' }, kids);
    chain(root);
    const color = pick(['#123456', 'rgba(1, 2, 3, 0.5)']);
    const expected = svgCoreAdapter.serializeSvgNode(root, { color });
    assert.match(expected, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, `paint iter ${iter}: root xmlns`);
    assert.match(expected, /<\/svg>$/, `paint iter ${iter}: svg root terminator`);
    assert.match(expected, /<path /, `paint iter ${iter}: path elements survive`);
    const words = packSvg1(root, { color });
    const rust = runRust(words);
    assert.equal(rust.setStatus, STATUS_OK, `paint iter ${iter}`);
    assert.equal(rust.serializeStatus, STATUS_OK, `paint iter ${iter}`);
    assert.equal(rust.text, expected, `paint iter ${iter}: raw kernel vs adapter byte parity`);
    assertSecurity(expected, `paint-${iter}`);
  }
});

test('sanitizer fuzz: attribute-name × hostile-value sweep parity', () => {
  const NAMES = [
    'fill', 'stroke', 'color', 'opacity', 'fill-opacity', 'stroke-width',
    'clip-path', 'mask', 'filter', 'cursor', 'marker-start', 'font-family',
    'vector-effect', 'display', 'visibility', 'href', 'xlink:href', 'src',
    'onload', 'onclick', 'xml:base', 'xml:lang', 'xml:space', 'data-x',
    'foo:bar', 'style', 'd', 'id', 'class', 'paint-order', 'text-anchor',
  ];
  const rnd = mulberry32(0xa11ce);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  for (let iter = 0; iter < 40; iter += 1) {
    const kids = [];
    for (let i = 0; i < 12; i += 1) {
      const n = 1 + Math.floor(rnd() * 5);
      let value = '';
      for (let k = 0; k < n; k += 1) value += pick(FRAGMENTS);
      const attrs = { [pick(NAMES)]: value };
      if (rnd() < 0.4) attrs[`data-${i}`] = value;
      kids.push(el('path', attrs));
    }
    const root = el('svg', { viewBox: '0 0 8 8' }, kids);
    chain(root);
    const options = rnd() < 0.5 ? { color: 'rgba(1, 2, 3, 0.5)' } : {};
    const expected = svgCoreAdapter.serializeSvgNode(root, options);
    assert.match(expected, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, `sweep iter ${iter}: root xmlns`);
    assert.match(expected, /<\/svg>$/, `sweep iter ${iter}: svg root terminator`);
    const words = packSvg1(root, options);
    const rust = runRust(words);
    assert.equal(rust.setStatus, STATUS_OK, `sweep iter ${iter}`);
    assert.equal(rust.serializeStatus, STATUS_OK, `sweep iter ${iter}`);
    assert.equal(rust.text, expected, `sweep iter ${iter}: raw kernel vs adapter byte parity`);
    assertSecurity(expected, `sweep-${iter}`);
  }
});

test('sanitizer fuzz: character-level CSS/attribute soup stays byte-identical', () => {
  const rnd = mulberry32(0x5a17c0de);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const ALPH = [
    'a', 'z', 'A', 'Z', '0', '1', '9', 'f', 'x', 'e', 'u', 'r', 'l', 'v', 's', 'c', 'p', 'i', 'n',
    't', 'g', 'h', 'm', 'o', '-', '_', '.', ':', ',', ';', '(', ')', '[', ']', '{', '}', '<', '>',
    '=', '"', "'", '\\', '/', '*', ' ', '\t', '\n', '\r', '\f', '\u000b', '\u0001', '\u0000',
    '\u007f', '\u00a0', '\u2028', 'é', '中', '😀', '#', '%', '!', '+', '~', '@', '?', '&', '|', '^', '$',
  ];
  const FIXED = [
    'url(', 'var(', 'image-set(', '-webkit-image-set(', 'image(', 'src(', 'type(', 'calc(',
    'expression(', '/*', '*/', '\\75 ', '\\000075', '!important', 'currentColor', 'inherit',
    'rgba(', 'hsl(', 'dppx', 'dpi', 'x', '1.5', '#fff',
  ];
  const randStr = (max) => {
    const n = Math.floor(rnd() * max);
    let s = '';
    for (let i = 0; i < n; i += 1) s += pick(ALPH);
    return s;
  };
  const mixed = () => {
    if (rnd() < 0.5) {
      const n = 1 + Math.floor(rnd() * 5);
      let s = '';
      for (let i = 0; i < n; i += 1) s += rnd() < 0.5 ? pick(FIXED) : randStr(6);
      return s;
    }
    return randStr(30);
  };
  const PROPS = [
    'fill', 'stroke', 'opacity', 'stroke-width', 'font-family', 'clip-path', 'mask',
    'fill-opacity', 'display', 'visibility', 'color', 'vector-effect', 'href', 'd', 'data-x',
  ];
  for (let iter = 0; iter < 120; iter += 1) {
    const kids = [];
    for (let i = 0; i < 12; i += 1) {
      const v = mixed();
      const prop = pick(PROPS);
      const attrs = {};
      if (rnd() < 0.6) attrs[prop] = v;
      if (rnd() < 0.6) attrs.style = `fill: ${v}; stroke: ${mixed()}; --x: ${mixed()}`;
      if (rnd() < 0.2) attrs.style = mixed();
      const node = el(pick(['rect', 'path', 'g', 'use', 'a', 'image']), attrs, []);
      if (rnd() < 0.7) node.childNodes = [text(mixed())];
      kids.push(node);
    }
    kids.push(el('style', {}, [text(mixed())]));
    const root = el('svg', {
      viewBox: '0 0 10 10',
      ...(rnd() < 0.5 ? { style: `--x: ${mixed()}` } : {}),
    }, kids);
    chain(root);
    const expected = svgCoreAdapter.serializeSvgNode(root, {});
    assert.match(expected, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, `char iter ${iter}: root xmlns`);
    assert.match(expected, /(?:<\/svg>|\/>)$/, `char iter ${iter}: svg root terminator`);
    const words = packSvg1(root, {});
    const rust = runRust(words);
    assert.equal(rust.setStatus, STATUS_OK, `char iter ${iter}: set_input`);
    assert.equal(rust.serializeStatus, STATUS_OK, `char iter ${iter}: serialize`);
    assert.equal(rust.text, expected, `char iter ${iter}: raw kernel vs adapter byte parity`);
  }
});
