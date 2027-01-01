// M1317: serialize invariants — SVG case-sensitive attribute casing
// (viewBox / gradientUnits), single escaping of `&` (parsed bare `&`
// emits exactly one `&amp;`), value-preserving literal `&amp;` identity
// (mirrors the air-vnode serializer contract), and currentColor
// resolution per module option ({color}, {overrideColor}, resolveStyle,
// authored color attributes/inline styles). Pure Node, self-contained.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { makeDoc, parseSvg } from './helpers.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

// Duck-typed element factory (helpers stay in this file per mission scope).
function el(tag, attrs, children = []) {
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    _tagLower: tag,
    _attrs: new Map(Object.entries(attrs)),
    childNodes: children,
    parentNode: null,
  };
  for (const child of children) child.parentNode = node;
  return node;
}

function textNode(data) {
  return { nodeType: 3, data, parentNode: null };
}

const FIXTURE = '<svg viewBox="0 0 24 24">'
  + '<linearGradient id="a" gradientUnits="userSpaceOnUse">'
  + '<stop offset="50%" stop-color="#f00"/></linearGradient>'
  + '<path fill="currentColor" d="M1 & 2"/></svg>';

test('mission fixture: viewBox/gradientUnits casing preserved, & escaped once, currentColor from color option', () => {
  const doc = makeDoc();
  const out = serializeSvgNode(parseSvg(doc, FIXTURE), { color: '#123456' });
  assert.match(out, /<svg [^>]*\bviewBox="0 0 24 24"/);
  assert.doesNotMatch(out, /\bviewbox=/);
  assert.match(out, /<linearGradient id="a" gradientUnits="userSpaceOnUse">/);
  assert.doesNotMatch(out, /gradientunits=/);
  assert.match(out, /<stop offset="50%" stop-color="#f00"\/>/);
  assert.match(out, /<path fill="#123456" d="M1 &amp; 2"\/>/);
  assert.doesNotMatch(out, /&amp;amp;/);
  assert.doesNotMatch(out, /currentColor/i);
});

test('mission fixture without options: casing kept, currentColor bakes to default black', () => {
  const doc = makeDoc();
  const out = serializeSvgNode(parseSvg(doc, FIXTURE));
  assert.match(out, /\bviewBox="0 0 24 24"/);
  assert.match(out, /gradientUnits="userSpaceOnUse"/);
  assert.match(out, /<path fill="#000000" d="M1 &amp; 2"\/>/);
  assert.doesNotMatch(out, /&amp;amp;/);
});

test('lowercase authored keys on duck-typed nodes canonicalize to SVG casing', () => {
  const grad = el('linearGradient', { id: 'a', gradientunits: 'userSpaceOnUse' }, [
    el('stop', { offset: '50%', 'stop-color': '#f00' }),
  ]);
  const root = el('svg', { viewbox: '0 0 24 24', preserveaspectratio: 'xMidYMid meet' }, [
    grad,
    el('path', { fill: 'currentColor', d: 'M1 & 2' }),
  ]);
  const out = serializeSvgNode(root, { color: '#123456' });
  assert.match(out, /\bviewBox="0 0 24 24"/);
  assert.match(out, /\bpreserveAspectRatio="xMidYMid meet"/);
  assert.match(out, /gradientUnits="userSpaceOnUse"/);
  assert.match(out, /<path fill="#123456" d="M1 &amp; 2"\/>/);
  assert.doesNotMatch(out, /&amp;amp;/);
});

test('attributes-Map and getAttributeNames channels also canonicalize casing', () => {
  const viaMap = {
    nodeType: 1,
    tagName: 'SVG',
    _tagLower: 'svg',
    attributes: new Map([['viewbox', '0 0 24 24']]),
    childNodes: [{
      nodeType: 1,
      tagName: 'PATH',
      _tagLower: 'path',
      attributes: new Map([['d', 'M1 & 2'], ['fill', 'currentColor']]),
      childNodes: [],
      parentNode: null,
    }],
    parentNode: null,
  };
  viaMap.childNodes[0].parentNode = viaMap;
  const outMap = serializeSvgNode(viaMap, { color: '#123456' });
  assert.match(outMap, /\bviewBox="0 0 24 24"/);
  assert.match(outMap, /<path d="M1 &amp; 2" fill="#123456"\/>/);

  const mk = (tag, obj) => ({
    nodeType: 1,
    tagName: tag.toUpperCase(),
    _tagLower: tag,
    childNodes: [],
    parentNode: null,
    getAttributeNames: () => Object.keys(obj),
    getAttribute: (n) => (n in obj ? obj[n] : null),
  });
  const grad = mk('linearGradient', { id: 'a', gradientUnits: 'userSpaceOnUse' });
  const path = mk('path', { d: 'M1 & 2', fill: 'currentColor' });
  const root = mk('svg', { viewBox: '0 0 24 24' });
  root.childNodes = [grad, path];
  grad.parentNode = root;
  path.parentNode = root;
  const outNames = serializeSvgNode(root, { color: '#123456' });
  assert.match(outNames, /\bviewBox="0 0 24 24"/);
  assert.match(outNames, /gradientUnits="userSpaceOnUse"/);
  assert.match(outNames, /<path d="M1 &amp; 2" fill="#123456"\/>/);
});

test('uppercase setAttribute names canonicalize (VIEWBOX / GRADIENTUNITS last write wins)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><linearGradient id="g"></linearGradient></svg>');
  svg.setAttribute('VIEWBOX', '0 0 10 10');
  svg.firstChild.setAttribute('GRADIENTUNITS', 'userSpaceOnUse');
  svg.firstChild.setAttribute('gradientUnits', 'objectBoundingBox');
  const out = serializeSvgNode(svg);
  assert.match(out, /\bviewBox="0 0 10 10"/);
  assert.match(out, /gradientUnits="objectBoundingBox"/);
  assert.doesNotMatch(out, /VIEWBOX|GRADIENTUNITS/);
});

test('bare & escapes exactly once in attribute values and text', () => {
  const doc = makeDoc();
  const out = serializeSvgNode(
    parseSvg(doc, '<svg viewBox="0 0 24 24"><text>A & B</text><path d="M1 & 2"/></svg>'),
  );
  assert.match(out, /<text>A &amp; B<\/text>/);
  assert.match(out, /<path d="M1 &amp; 2"\/>/);
  assert.doesNotMatch(out, /&amp;amp;/);
});

test('literal &-entity stored values keep identity (M1317-r2: &amp;amp; round trip)', () => {
  const doc = makeDoc();
  // Stored values are the unescaped strings: the parser decodes
  // references on ingest ("&amp;amp;" -> "&amp;") and setAttribute
  // stores verbatim. Serializing must escape the bare "&" of that
  // literal exactly once, so the value parses back unchanged — the
  // same contract as audit/src/air-vnode/serialize.mjs (M1317 P2-1).
  const parsed = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M1 &amp;amp; 2" data-q="&amp;quot;"/><text>A &amp;amp; B &amp;gt; C</text></svg>');
  assert.equal(parsed.firstChild.getAttribute('d'), 'M1 &amp; 2');
  assert.equal(parsed.lastChild.firstChild.data, 'A &amp; B &gt; C');
  const out = serializeSvgNode(parsed);
  assert.match(out, /<path d="M1 &amp;amp; 2" data-q="&amp;quot;"/);
  assert.match(out, /<text>A &amp;amp; B &amp;gt; C<\/text>/);
  const reparsed = parseSvg(doc, out);
  assert.equal(reparsed.firstChild.getAttribute('d'), 'M1 &amp; 2');
  assert.equal(reparsed.firstChild.getAttribute('data-q'), '&quot;');
  assert.equal(reparsed.lastChild.firstChild.data, 'A &amp; B &gt; C');

  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0"/><text>x</text></svg>');
  svg.firstChild.setAttribute('d', 'M1 &amp; 2');
  svg.firstChild.setAttribute('data-q', 'say &quot;hi&quot; &apos;ok&apos;');
  svg.lastChild.firstChild.data = 'Tom &amp; Jerry &lt;3';
  const outProg = serializeSvgNode(svg);
  assert.match(outProg, /<path d="M1 &amp;amp; 2" data-q="say &amp;quot;hi&amp;quot; &amp;apos;ok&amp;apos;"\/>/);
  assert.match(outProg, /<text>Tom &amp;amp; Jerry &amp;lt;3<\/text>/);
  const backProg = parseSvg(doc, outProg);
  assert.equal(backProg.firstChild.getAttribute('d'), 'M1 &amp; 2');
  assert.equal(backProg.firstChild.getAttribute('data-q'), 'say &quot;hi&quot; &apos;ok&apos;');
  assert.equal(backProg.lastChild.firstChild.data, 'Tom &amp; Jerry &lt;3');

  const duck = el('svg', { viewBox: '0 0 24 24' }, [
    el('path', { d: 'M1 &amp; 2', fill: 'currentColor' }),
  ]);
  const duckOut = serializeSvgNode(duck, { color: '#123456' });
  assert.match(duckOut, /<path d="M1 &amp;amp; 2" fill="#123456"\/>/);
  assert.equal(duckOut.includes('&amp;amp;amp;'), false);
});

test('non-XML references and bare < > " still escape once (standalone XML stays well-formed)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0"/><text>x</text></svg>');
  svg.firstChild.setAttribute('data-q', 'a &copy; b &#38; "c"');
  svg.lastChild.firstChild.data = '1 < 2 > 0 &amp x';
  const out = serializeSvgNode(svg);
  assert.match(out, /data-q="a &amp;copy; b &amp;#38; &quot;c&quot;"/);
  assert.match(out, /<text>1 &lt; 2 &gt; 0 &amp;amp x<\/text>/);
});

test('<style> text: bare & escapes once, literal &amp; keeps identity', () => {
  const doc = makeDoc();
  const bare = serializeSvgNode(
    parseSvg(doc, '<svg viewBox="0 0 24 24"><style>.a::after{content:"&"}</style><path d="M0 0"/></svg>'),
  );
  assert.match(bare, /<style>\.a::after\{content:"&amp;"\}<\/style>/);
  assert.doesNotMatch(bare, /&amp;amp;/);

  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><style>x</style><path d="M0 0"/></svg>');
  svg.firstChild.firstChild.data = '.a{content:"&amp;"}';
  const pre = serializeSvgNode(svg);
  assert.match(pre, /<style>\.a\{content:"&amp;amp;"\}<\/style>/);
  assert.equal(parseSvg(doc, pre).firstChild.firstChild.data, '.a{content:"&amp;"}');
});

test('serialize -> parse -> serialize round trip is a fixed point', () => {
  const doc = makeDoc();
  const html = '<svg viewBox="0 0 24 24"><text>Tom &amp; Jerry &lt;3</text>'
    + '<path d="M1 &amp; 2" fill="currentColor"/></svg>';
  const once = serializeSvgNode(parseSvg(doc, html), { color: '#123456' });
  const twice = serializeSvgNode(parseSvg(doc, once), { color: '#123456' });
  assert.equal(twice, once);
  assert.doesNotMatch(once, /&amp;amp;/);
});

test('currentColor resolves from authored root color attribute', () => {
  const doc = makeDoc();
  const out = serializeSvgNode(
    parseSvg(doc, '<svg viewBox="0 0 24 24" color="#123456"><path d="M0 0" fill="currentColor"/></svg>'),
  );
  assert.match(out, /<path d="M0 0" fill="#123456"\/>/);
});

test('currentColor resolves from root inline style color', () => {
  const doc = makeDoc();
  const out = serializeSvgNode(
    parseSvg(doc, '<svg viewBox="0 0 24 24" style="color: #445566"><path d="M0 0" fill="currentColor"/></svg>'),
  );
  assert.match(out, /<path d="M0 0" fill="#445566"\/>/);
});

test('currentColor inherits through nested groups; intermediate override wins only in its subtree', () => {
  const doc = makeDoc();
  const out = serializeSvgNode(
    parseSvg(
      doc,
      '<svg viewBox="0 0 24 24" color="#111111">'
      + '<g color="#222222"><path d="M0 0" fill="currentColor"/></g>'
      + '<g style="color: #a1b2c3"><path d="M1 1" stroke="currentColor"/></g>'
      + '<path d="M2 2" fill="currentColor"/></svg>',
    ),
  );
  assert.match(out, /<g color="#222222"><path d="M0 0" fill="#222222"\/><\/g>/);
  assert.match(out, /<path d="M1 1" stroke="#a1b2c3"\/>/);
  assert.match(out, /<path d="M2 2" fill="#111111"\/>/);
});

test('currentColor variants: stroke, stop-color, inline style, any casing', () => {
  const duck = el('svg', { viewBox: '0 0 24 24', color: '#111111' }, [
    el('path', { d: 'M0 0', stroke: 'currentColor' }),
    el('path', { d: 'M0 0', fill: 'CURRENTCOLOR' }),
    el('path', { d: 'M0 0', style: 'fill: currentColor; stroke: currentColor' }),
    el('linearGradient', { id: 'g', gradientUnits: 'userSpaceOnUse' }, [
      el('stop', { offset: '0%', 'stop-color': 'currentColor' }),
    ]),
  ]);
  const out = serializeSvgNode(duck);
  assert.match(out, /<path d="M0 0" stroke="#111111"\/>/);
  assert.match(out, /<path d="M0 0" fill="#111111"\/>/);
  assert.match(out, /style="fill: #111111; stroke: #111111"/);
  assert.match(out, /gradientUnits="userSpaceOnUse"/);
  assert.match(out, /<stop offset="0%" stop-color="#111111"\/>/);
  assert.doesNotMatch(out, /currentcolor/i);
});

test('currentColor resolves per resolveStyle: function, Map (kebab), plain object', () => {
  const doc = makeDoc();
  const html = '<svg viewBox="0 0 24 24"><path d="M0 0" fill="currentColor"/></svg>';

  const byFn = serializeSvgNode(parseSvg(doc, html), {
    resolveStyle: (n) => (n._tagLower === 'path' ? { color: '#fedcba' } : null),
  });
  assert.match(byFn, /<path d="M0 0" fill="#fedcba" color="#fedcba"\/>/);

  const svgMap = parseSvg(doc, html);
  const byMap = serializeSvgNode(svgMap, {
    resolveStyle: new Map([[svgMap.firstChild, { color: '#020202', 'stop-color': '#010101' }]]),
  });
  assert.match(byMap, /<path d="M0 0" fill="#020202" color="#020202" stop-color="#010101"\/>/);

  const byObj = serializeSvgNode(parseSvg(doc, html), {
    resolveStyle: () => ({ fill: 'currentColor', color: '#00ff00' }),
  });
  assert.match(byObj, /fill="#00ff00"/);
  assert.doesNotMatch(byObj, /currentColor/i);
});

test('overrideColor forces the effective color over authored root color', () => {
  const doc = makeDoc();
  const out = serializeSvgNode(
    parseSvg(doc, '<svg viewBox="0 0 24 24" color="#111111"><path d="M0 0" fill="currentColor" stroke="currentColor"/></svg>'),
    { overrideColor: '#999999' },
  );
  assert.match(out, /color="#999999"/);
  assert.match(out, /<path d="M0 0" fill="#999999" stroke="#999999"\/>/);
  assert.doesNotMatch(out, /#111111/);
});

test('color option currentColor is treated as unset (bakes to default black)', () => {
  const doc = makeDoc();
  const out = serializeSvgNode(
    parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" fill="currentColor"/></svg>'),
    { color: 'currentColor' },
  );
  assert.match(out, /<path d="M0 0" fill="#000000"\/>/);
  assert.doesNotMatch(out, /currentColor/i);
});

test('var(--x, currentColor) fallback bakes; defined var() substitutes before the bake', () => {
  const doc = makeDoc();
  const fallback = serializeSvgNode(
    parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" fill="var(--missing, currentColor)"/></svg>'),
    { color: '#123456' },
  );
  assert.match(fallback, /fill="var\(--missing, #123456\)"/);

  const defined = serializeSvgNode(
    parseSvg(doc, '<svg viewBox="0 0 24 24" style="--ink: #abcdef"><path d="M0 0" fill="var(--ink)"/></svg>'),
  );
  assert.match(defined, /<path d="M0 0" fill="#abcdef"\/>/);

  const definedCc = serializeSvgNode(
    parseSvg(doc, '<svg viewBox="0 0 24 24" style="--ink: currentColor" color="#123456"><path d="M0 0" fill="var(--ink)"/></svg>'),
  );
  assert.match(definedCc, /<path d="M0 0" fill="#123456"\/>/);
});

test('parent color="currentColor" inherits the option color down to descendants', () => {
  const doc = makeDoc();
  const out = serializeSvgNode(
    parseSvg(doc, '<svg viewBox="0 0 24 24"><g color="currentColor"><path d="M0 0" fill="currentColor"/></g></svg>'),
    { color: '#123456' },
  );
  assert.match(out, /<g color="#123456"><path d="M0 0" fill="#123456"\/><\/g>/);
});
