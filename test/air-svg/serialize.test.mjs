import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { svgToDataUrl } from '../../src/air-svg/svg-query.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { collectInlineDecls, sanitizeStyleDecls, formatDecls } from '../../src/air-svg/svg-query.mjs';
import { parseSvg, makeDoc } from './helpers.mjs';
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

test('serializes a basic svg with xmlns, viewBox and viewBox-derived size', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M1 2L3 4" fill="red"/></svg>');
  const out = serializeSvgNode(svg);
  assert.match(out, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(out, /viewBox="0 0 24 24"/);
  assert.match(out, /width="24" height="24"/);
  assert.match(out, /<path d="M1 2L3 4" fill="red"\/>/);
});

test('explicit width/height options override root attributes and derive when absent', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 12" width="10" height="10"><rect width="4" height="4"/></svg>');
  const overridden = serializeSvgNode(svg, { width: 48, height: '100%' });
  assert.match(overridden, /width="48" height="100%"/);
  assert.match(overridden, /<rect width="4" height="4"\/>/);
  const plain = serializeSvgNode(svg);
  assert.match(plain, /width="10" height="10"/);
});

test('preserves camelCase viewBox/preserveAspectRatio/gradient units and nested groups', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10" preserveAspectRatio="xMidYMid meet"><defs>'
    + '<linearGradient id="g" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#fff"/></linearGradient>'
    + '</defs><g fill="none"><circle cx="5" cy="5" r="4"/></g></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /preserveAspectRatio="xMidYMid meet"/);
  assert.match(out, /<linearGradient id="g" gradientUnits="userSpaceOnUse">/);
  assert.match(out, /<stop offset="0" stop-color="#fff"\/>/);
  assert.match(out, /<g fill="none"><circle cx="5" cy="5" r="4"\/><\/g>/);
});

test('escapes attribute quotes and text content', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><text x="1" y="2">a &lt; b &amp; "c"</text></svg>');
  const out = serializeSvgNode(svg);
  assert.match(out, /<text x="1" y="2">a &lt; b &amp; "c"<\/text>/);
});

test('rejects non-svg nodes and invalid dimensions', () => {
  const doc = makeDoc();
  const div = parseSvg(doc, '<div><svg viewBox="0 0 1 1"></svg></div>');
  assert.throws(() => serializeSvgNode(div), /<svg> element/);
  assert.throws(() => serializeSvgNode(null), /<svg> element/);
  const svg = div.firstChild;
  assert.throws(() => serializeSvgNode(svg, { width: 0 }), /positive number/);
  assert.throws(() => serializeSvgNode(svg, { width: -3 }), /positive number/);
  assert.throws(() => serializeSvgNode(svg, { height: Number.NaN }), /positive number/);
  assert.throws(() => serializeSvgNode(svg, { width: 'wide' }), /invalid width/);
  assert.throws(() => serializeSvgNode(svg, { width: {} }), /must be a number or string/);
  assert.throws(() => serializeSvgNode(svg, { color: 42 }), /color must be a string/);
  assert.throws(() => serializeSvgNode(svg, { color: '  ' }), /non-empty/);
});

test('rejects invalid resolveStyle option shapes', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 1 1"></svg>');
  assert.throws(() => serializeSvgNode(svg, { resolveStyle: 42 }), /resolveStyle/);
  assert.doesNotThrow(() => serializeSvgNode(svg, { resolveStyle: new Map() }));
  assert.doesNotThrow(() => serializeSvgNode(svg, { resolveStyle: {} }));
});

test('bakes currentColor from the color option into fills and inline styles', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M0 0" fill="currentColor" stroke="currentColor" '
    + 'style="color: currentColor; fill: currentColor"/></svg>',
  );
  const out = serializeSvgNode(svg, { color: '#123456' });
  assert.match(out, /<path d="M0 0" fill="#123456" stroke="#123456"/);
  assert.match(out, /style="color: #123456; fill: #123456"/);
  assert.match(out, /color="#123456"/);
  assert.doesNotMatch(out, /currentColor/i);
});

test('defaults currentColor to black and inherits through nested groups', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g fill="currentColor"><path d="M0 0" stroke="currentColor"/></g></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /<g fill="#000000">/);
  assert.match(out, /<path d="M0 0" stroke="#000000"\/>/);
});

test('inherits computed color from an ancestor presentation color attribute', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g color="rgb(1, 2, 3)"><path d="M0 0" fill="currentColor"/></g></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /<path d="M0 0" fill="rgb\(1, 2, 3\)"\/>/);
});

test('keeps inline style declarations and drops event attributes', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" onload="boot()"><path d="M0 0" style="opacity: 0.5; stroke-width: 2" onclick="tap()"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /<path d="M0 0" style="opacity: 0\.5; stroke-width: 2"\/>/);
  assert.doesNotMatch(out, /onclick/);
  assert.doesNotMatch(out, /onload/);
});

test('drops script and SMIL elements with their subtrees', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><script>alert(1)</script><animate attributeName="x" values="0;1"/>'
    + '<circle r="4"><set attributeName="y"/></circle><animateTransform attributeName="transform"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /script/);
  assert.doesNotMatch(out, /animate/);
  assert.doesNotMatch(out, /<set/);
  assert.match(out, /<circle r="4"\/>/);
});

test('drops foreignObject and embedding elements with subtrees', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><foreignObject width="10"><div>hi</div></foreignObject>'
    + '<iframe src="https://example.com"></iframe><circle r="2"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /foreignObject/);
  assert.doesNotMatch(out, /iframe/);
  assert.match(out, /<circle r="2"\/>/);
});

test('strips external hrefs but keeps fragment and data-image references', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
    + '<a href="https://evil.example/x"><circle r="2"/></a>'
    + '<use href="#icon"/><use href="icons.svg#icon"/>'
    + '<image href="data:image/png;base64,iVBORw0KGgo="/>'
    + '<use xlink:href="#legacy"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /<a><circle r="2"\/><\/a>/);
  assert.match(out, /<use href="#icon"\/>/);
  assert.match(out, /<use\/>/);
  assert.match(out, /<image href="data:image\/png;base64,iVBORw0KGgo="\/>/);
  assert.match(out, /<use xlink:href="#legacy"\/>/);
  assert.match(out, /xmlns:xlink="http:\/\/www\.w3\.org\/1999\/xlink"/);
  assert.doesNotMatch(out, /evil\.example/);
  assert.doesNotMatch(out, /icons\.svg/);
});

test('strips javascript: hrefs and unsafe paint url() references', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><a href="javascript:alert(1)"><circle r="2"/></a>'
    + '<rect fill="url(https://evil.example/p.svg#g)" width="3"/>'
    + '<rect fill="url(#grad)" width="3"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /javascript:/i);
  assert.doesNotMatch(out, /evil\.example/);
  assert.match(out, /<rect width="3"\/>/);
  assert.match(out, /<rect fill="url\(#grad\)" width="3"\/>/);
});

test('sanitizes inline style: drops expression/behavior/external urls, keeps fragment urls', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M0 0" style="fill: url(#ok); stroke: url(https://evil.example/x); '
    + 'opacity: expression(alert(1)); behavior: url(x.htc); stroke-width: 2"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /style="fill: url\(#ok\); stroke-width: 2"/);
  assert.doesNotMatch(out, /expression/);
  assert.doesNotMatch(out, /behavior/);
  assert.doesNotMatch(out, /evil\.example/);
});

test('keeps a safe <style> element and drops one with external references', () => {
  const doc = makeDoc();
  const safe = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.icon { fill: red; }</style><path d="M0 0"/></svg>',
  );
  const safeOut = serializeSvgNode(safe);
  assert.match(safeOut, /<style>\.icon \{ fill: red; \}<\/style>/);

  const unsafe = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>@import url("https://evil.example/x.css");</style><path d="M0 0"/></svg>',
  );
  const unsafeOut = serializeSvgNode(unsafe);
  assert.doesNotMatch(unsafeOut, /<style/);
  assert.doesNotMatch(unsafeOut, /@import/);

  const withUrl = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.a { fill: url(https://evil.example/p.svg#g); }</style><path d="M0 0"/></svg>',
  );
  assert.doesNotMatch(serializeSvgNode(withUrl), /<style/);
});

test('resolveStyle function overrides fill/stroke and strips them from inline style', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M0 0" style="fill: red; opacity: 0.9; stroke: blue; stroke-width: 3"/></svg>',
  );
  const out = serializeSvgNode(svg, {
    resolveStyle: () => ({ fill: '#00ff00', stroke: 'currentColor', opacity: 0.25 }),
    color: '#111111',
  });
  assert.match(out, /<path d="M0 0" fill="#00ff00" stroke="#111111" opacity="0\.25" style="stroke-width: 3"\/>/);
  assert.doesNotMatch(out, /fill: red/);
});

test('resolveStyle Map supplies per-node computed values', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0"/></svg>');
  const path = svg.firstChild;
  const out = serializeSvgNode(svg, {
    resolveStyle: new Map([[path, { fill: 'rgb(9, 8, 7)', 'fill-opacity': '50%' }]]),
  });
  assert.match(out, /<path d="M0 0" fill="rgb\(9, 8, 7\)" fill-opacity="0\.5"\/>/);
});

test('resolveStyle resolver object receives each element node', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><g><path d="M0 0"/></g></svg>');
  const seen = [];
  const out = serializeSvgNode(svg, {
    resolveStyle: {
      resolveNode(node) {
        seen.push(node.tagName);
        return node.tagName === 'path' ? { strokeWidth: 4, color: '#abcdef' } : null;
      },
    },
  });
  assert.deepEqual(seen, ['svg', 'g', 'path']);
  assert.match(out, /<path d="M0 0" color="#abcdef" stroke-width="4"\/>/);
});

test('concrete svg modules expose the adapter-backed serializeSvgNode backed by svg-serialize.mjs', async () => {
  const adapter = await import('../../src/air-svg/svg-core-adapter.mjs');
  const direct = await import('../../src/air-svg/svg-serialize.mjs');
  const query = await import('../../src/air-svg/svg-query.mjs');
  assert.equal(typeof direct.serializeSvgNode, 'function');
  assert.equal(direct.serializeSvgNode, serializeSvgNode);
  assert.equal(typeof query.svgToDataUrl, 'function');
  assert.equal(query.svgToDataUrl, svgToDataUrl);
  assert.equal(typeof adapter.createSvgCoreAdapter, 'function');
  assert.equal(typeof adapter.configureSvgCore, 'function');
});

test('svgToDataUrl encodes markup and rejects non-strings', () => {
  const url = svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  assert.ok(url.startsWith('data:image/svg+xml;charset=utf-8,'));
  assert.equal(decodeURIComponent(url.slice('data:image/svg+xml;charset=utf-8,'.length)), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  assert.throws(() => svgToDataUrl(42), /must be a string/);
  assert.throws(() => svgToDataUrl(null), /must be a string/);
});

test('serializes duck-typed plain-object svg nodes', () => {
  const path = {
    nodeType: 1,
    tagName: 'path',
    childNodes: [],
    _attrs: new Map([['d', 'M0 0'], ['fill', 'currentColor'], ['style', 'fill: currentColor']]),
    style: {},
  };
  const svg = {
    nodeType: 1,
    tagName: 'svg',
    childNodes: [path],
    _attrs: new Map([['viewBox', '0 0 8 8']]),
    style: {},
  };
  const out = serializeSvgNode(svg, { color: '#222222' });
  assert.match(out, /viewBox="0 0 8 8" width="8" height="8"/);
  assert.match(out, /<path d="M0 0" fill="#222222" style="fill: #222222"\/>/);
});

test('cyclic and overly deep subtrees fail closed instead of recursing forever', () => {
  const cycGroup = { nodeType: 1, tagName: 'g', childNodes: [], _attrs: new Map(), style: {} };
  const cycSvg = { nodeType: 1, tagName: 'svg', childNodes: [cycGroup], _attrs: new Map([['viewBox', '0 0 1 1']]), style: {} };
  cycGroup.childNodes.push(cycSvg);
  assert.throws(() => serializeSvgNode(cycSvg), /cyclic/);

  let deep = { nodeType: 1, tagName: 'g', childNodes: [], _attrs: new Map(), style: {} };
  const root = { nodeType: 1, tagName: 'svg', childNodes: [deep], _attrs: new Map([['viewBox', '0 0 1 1']]), style: {} };
  for (let i = 0; i < 600; i++) {
    const next = { nodeType: 1, tagName: 'g', childNodes: [], _attrs: new Map(), style: {} };
    deep.childNodes.push(next);
    deep = next;
  }
  assert.throws(() => serializeSvgNode(root), /max depth/);
});


test('drops attribute names that would break out of XML markup (P1-1)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><rect width="3"/></svg>');
  const rect = svg.firstChild;
  rect.setAttribute('width="1" onload="alert(1)"', 'x');
  rect.setAttribute('onload', 'boot()');
  rect.setAttribute('ONCLICK', 'tap()');
  rect.setAttribute('foo:onload', 'x');
  rect.setAttribute('bad name', 'x');
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /onload|onclick|alert|bad name/i);
  assert.match(out, /<rect width="3"\/>/);
});

test('drops elements with invalid or non-allowlisted SVG tag names (P1-1)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><circle r="2"/></svg>');
  const ns = 'http://www.w3.org/2000/svg';
  // document.createElementNS now spec-validates names (M1033), so hostile names
  // with markup/spaces can no longer be manufactured via the document. Probe the
  // serializers defense-in-depth allowlist directly with element-like nodes
  // pushed into childNodes (serializeSvgNode accepts duck-typed nodes), and keep
  // the two spec-valid names via real createElementNS for the same drop path.
  const hostile = (tagName) => ({
    nodeType: 1,
    tagName,
    localName: tagName,
    nodeName: tagName.toUpperCase(),
    childNodes: [],
    _attrs: new Map(),
    style: {},
  });
  svg.childNodes.push(hostile('g><script>globalThis.pwned=1</script>'));
  svg.childNodes.push(hostile('g onclick="alert(1)"'));
  svg.appendChild(doc.createElementNS(ns, 'SCRIPT'));
  svg.appendChild(doc.createElementNS(ns, 'unknown-widget'));
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /script|pwned|onclick|alert|unknown-widget/i);
  assert.match(out, /^<svg[^>]*><circle r="2"\/><\/svg>$/);
});

test('keeps xml namespace attributes and drops unknown namespace prefixes (P1-1)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" xml:lang="zh" xml:space="preserve" foo:bar="x">'
    + '<path d="M0 0" aria-label="ok" data-kind="icon"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /xml:lang="zh" xml:space="preserve"/);
  assert.doesNotMatch(out, /foo:bar/);
  assert.match(out, /aria-label="ok" data-kind="icon"/);
});

test('sanitizes xlink:href with the same fragment/data policy as href (P1-2)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
    + '<use xlink:href="https://evil.example/a.svg#x"/>'
    + '<use xlink:href="java&#9;script:alert(1)"/>'
    + '<use xlink:href="javascript:alert(1)"/>'
    + '<use xlink:href="#icon"/>'
    + '<image xlink:href="data:image/png;base64,iVBORw0KGgo="/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /evil\.example|javascript|script:/i);
  assert.match(out, /<use xlink:href="#icon"\/>/);
  assert.match(out, /<image xlink:href="data:image\/png;base64,iVBORw0KGgo="\/>/);
  assert.match(out, /xmlns:xlink="http:\/\/www\.w3\.org\/1999\/xlink"/);
});

test('drops non-href xlink attributes and xml:base without unbound prefixes (P1-2)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" xml:base="https://evil.example/">'
    + '<a xlink:title="tip" xlink:actuate="onLoad"><use href="#ok"/></a></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /xlink:title|xlink:actuate|xml:base|evil\.example/);
  assert.doesNotMatch(out, /xmlns:xlink/);
  assert.match(out, /<a><use href="#ok"\/><\/a>/);
});

test('drops unclosed url( tokens in attributes, inline style and style elements (P1-3)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
    + '<rect width="3" fill="url(https://evil.example/g"/>'
    + '<rect width="3" style="fill:url(https://evil.example/g"/>'
    + '<style>.a{fill:url(https://evil.example/g</style><path d="M0 0"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /evil\.example|url\(|<style/);
  assert.match(out, /<rect width="3"\/>/);
});

test('decodes CSS escapes and comments before blocking imports, expression and url() (P1-3)', () => {
  const doc = makeDoc();
  const bs = String.fromCharCode(92);
  const styleContents = [
    `@${bs}69 mport "https://evil.example/x.css";`,
    `.a { fill: u${bs}72l(https://evil.example/x.svg); }`,
    `.a { fill: u${bs}72 l(https://evil.example/x.svg); }`,
    '.a { fill: u/**/rl(https://evil.example/x.svg); }',
    `.a { fill: expression${bs}28 alert(1)${bs}29; }`,
  ];
  for (const css of styleContents) {
    const svg = parseSvg(
      doc,
      `<svg viewBox="0 0 24 24"><style>${css}</style><path d="M0 0"/></svg>`,
    );
    const out = serializeSvgNode(svg);
    assert.doesNotMatch(out, /<style|evil\.example|@import/i);
  }
  const safe = parseSvg(doc, '<svg viewBox="0 0 24 24"><style>.a { fill: url(#ok); }</style><path d="M0 0"/></svg>');
  assert.match(serializeSvgNode(safe), /<style>\.a \{ fill: url\(#ok\); \}<\/style>/);
});

test('drops escaped or comment-obfuscated url() in inline style (P1-3)', () => {
  const doc = makeDoc();
  const bs = String.fromCharCode(92);
  const svg = parseSvg(
    doc,
    `<svg viewBox="0 0 24 24">`
    + `<rect width="3" style="fill:u${bs}72l(https://evil.example/x)"/>`
    + '<rect width="3" style="fill:u/**/rl(https://evil.example/x)"/>'
    + `<rect width="3" style="fill:expression${bs}28 alert(1)${bs}29"/>`
    + '<rect width="3" style="fill: url(#ok)"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /evil\.example|expression|u\/\*\*\/rl/);
  assert.match(out, /<rect width="3" style="fill: url\(#ok\)"\/>/);
});

test('rejects unsafe color option payloads and keeps safe CSS colors (P1-3)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><rect width="3" style="fill: currentColor"/></svg>');
  const bs = String.fromCharCode(92);
  const payloads = [
    'red; background-image: url(https://evil.example/x)',
    'red} body { color: blue',
    'url(https://evil.example/x)',
    `u${bs}72l(https://evil.example/x)`,
    'red; display: block',
  ];
  for (const payload of payloads) {
    assert.throws(() => serializeSvgNode(svg, { color: payload }), /safe CSS color/);
  }
  const ok = serializeSvgNode(svg, { color: 'rgb(1, 2, 3)' });
  assert.match(ok, /style="fill: rgb\(1, 2, 3\)"/);
  assert.match(ok, /color="rgb\(1, 2, 3\)"/);
  const safe = serializeSvgNode(svg, { color: 'hsl(10, 20%, 30%)' });
  assert.match(safe, /style="fill: hsl\(10, 20%, 30%\)"/);
});

test('drops unsafe resolveStyle paint/color values and keeps local paints (P1-3)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>');
  const out = serializeSvgNode(svg, {
    color: '#123456',
    resolveStyle: () => ({
      fill: 'url(https://evil.example/p.svg#g)',
      stroke: 'blue; background-image: url(https://evil.example/x)',
      color: 'red; background-image: url(https://evil.example/x)',
    }),
  });
  assert.doesNotMatch(out, /evil\.example|background-image|url\(https/);
  assert.match(out, /<path d="M0 0" fill="red"\/>/);
  assert.match(out, /color="#123456"/);
  const safe = serializeSvgNode(svg, {
    resolveStyle: () => ({ fill: 'url(#grad)', stroke: 'var(--ink)' }),
  });
  assert.match(safe, /fill="url\(#grad\)" stroke="var\(--ink\)"/);
});

test('drops unsafe presentation attributes and keeps local paint references (P1-3)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
    + '<rect width="3" fill="url(https://evil.example/p.svg#g)"/>'
    + '<rect width="3" fill="url(#grad)" stroke="rgb(1, 2, 3)"/>'
    + '<rect width="3" fill="red; background-image: url(https://evil.example/x)"/>'
    + '<rect width="3" opacity="0.5"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /evil\.example|background-image/);
  assert.match(out, /<rect width="3" fill="url\(#grad\)" stroke="rgb\(1, 2, 3\)"\/>/);
  assert.match(out, /<rect width="3" opacity="0\.5"\/>/);
});

test('bakes currentColor only as a standalone token, preserving fragment ids and var names (P2-2)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
    + '<defs><linearGradient id="currentColorGrad"><stop offset="0" stop-color="#fff"/></linearGradient></defs>'
    + '<rect width="3" fill="url(#currentColorGrad)" stroke="var(--currentColorX)" color="currentColor" '
    + 'style="fill: currentColor; stroke: currentColorX"/></svg>',
  );
  const out = serializeSvgNode(svg, { color: '#010203' });
  assert.match(out, /fill="url\(#currentColorGrad\)" stroke="var\(--currentColorX\)" color="#010203"/);
  assert.match(out, /style="fill: #010203; stroke: currentColorX"/);
  assert.doesNotMatch(out, /##010203|var\(--#010203/);
});

test('never self-closes an empty or attributed style element (P2-3)', () => {
  const doc = makeDoc();
  const empty = parseSvg(doc, '<svg viewBox="0 0 24 24"><style></style><path d="M0 0"/></svg>');
  const emptyOut = serializeSvgNode(empty);
  assert.match(emptyOut, /<style><\/style>/);
  assert.doesNotMatch(emptyOut, /<style\/>/);
  const withAttr = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style media="screen" onclick="tap()"></style><path d="M0 0"/></svg>',
  );
  const attrOut = serializeSvgNode(withAttr);
  assert.match(attrOut, /<style media="screen"><\/style>/);
  assert.doesNotMatch(attrOut, /onclick|<style[^>]*\/>/);
});

test('serializes fragment and document children and rejects cyclic or over-deep fragments (P2-3)', () => {
  const pathNode = { nodeType: 1, tagName: 'path', childNodes: [], _attrs: new Map([['d', 'M0 0']]), style: {} };
  const frag = { nodeType: 11, childNodes: [pathNode, { nodeType: 3, data: 'txt' }] };
  const docNode = { nodeType: 9, childNodes: [{ nodeType: 1, tagName: 'circle', childNodes: [], _attrs: new Map([['r', '2']]), style: {} }] };
  const svg = {
    nodeType: 1,
    tagName: 'svg',
    childNodes: [frag, docNode],
    _attrs: new Map([['viewBox', '0 0 8 8']]),
    style: {},
  };
  const out = serializeSvgNode(svg);
  assert.match(out, /<path d="M0 0"\/>txt<circle r="2"\/>/);

  const cyc = { nodeType: 11, childNodes: [] };
  cyc.childNodes.push(cyc);
  const cycRoot = {
    nodeType: 1,
    tagName: 'svg',
    childNodes: [cyc],
    _attrs: new Map([['viewBox', '0 0 1 1']]),
    style: {},
  };
  assert.throws(() => serializeSvgNode(cycRoot), (err) => err instanceof TypeError && /cyclic/.test(err.message));

  let chain = { nodeType: 11, childNodes: [] };
  for (let i = 0; i < 600; i += 1) chain = { nodeType: 11, childNodes: [chain] };
  const deepRoot = {
    nodeType: 1,
    tagName: 'svg',
    childNodes: [chain],
    _attrs: new Map([['viewBox', '0 0 1 1']]),
    style: {},
  };
  assert.throws(() => serializeSvgNode(deepRoot), (err) => err instanceof RangeError && /max depth/.test(err.message));
});


test('rejects markup-looking paint payloads while allowing quoted local paint urls (P1-3)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" style="fill: currentColor"/><rect width="3" fill="url(\'#grad\')"/></svg>',
  );
  assert.throws(() => serializeSvgNode(svg, { color: 'red" onload="alert(1)' }), /safe CSS color/);
  const out = serializeSvgNode(svg, {
    resolveStyle: () => ({ fill: "url('#grad')", stroke: 'red" onload="x' }),
  });
  assert.doesNotMatch(out, /onload/);
  assert.match(out, /fill="url\('#grad'\)"/);
});


test('does not let an unclosed comment inside a CSS string hide a later url (P1-3)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.a{content:"/*"} .b{fill:url(https://evil.example/x)}</style>'
    + '<path d="M0 0"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /<style|evil\.example/);
  const inline = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" style="content: &quot;/*&quot;; fill:url(https://evil.example/x)"/></svg>',
  );
  const inlineOut = serializeSvgNode(inline);
  assert.doesNotMatch(inlineOut, /evil\.example|url\(https/);
});


test('bakes a currentColor fallback inside var() without changing the custom property name (P2-2)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" fill="var(--currentColorFill, currentColor)" '
    + 'stroke="var(--strokeColor, url(#currentColorGrad))"/></svg>',
  );
  const out = serializeSvgNode(svg, { color: '#224466' });
  assert.match(out, /fill="var\(--currentColorFill, #224466\)"/);
  assert.match(out, /stroke="var\(--strokeColor, url\(#currentColorGrad\)\)"/);
});

function hasOnlyXml10Chars(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return false;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return false;
    if (code === 0x9 || code === 0xa || code === 0xd) continue;
    if (code >= 0x20 && code <= 0xd7ff) continue;
    if (code >= 0xe000 && code <= 0xfffd) continue;
    return false;
  }
  return true;
}

function parseEmittedStyle(cssText) {
  const out = [];
  if (typeof cssText !== 'string') return out;
  let cur = '';
  let quote = null;
  let depth = 0;
  const flush = () => {
    const chunk = cur;
    cur = '';
    const idx = chunk.indexOf(':');
    if (idx <= 0) return;
    out.push({ prop: chunk.slice(0, idx).trim(), value: chunk.slice(idx + 1).trim() });
  };
  for (let i = 0; i < cssText.length; i += 1) {
    const ch = cssText[i];
    if (quote !== null) {
      cur += ch;
      if (ch === '\\' && i + 1 < cssText.length) {
        cur += cssText[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < cssText.length) {
      cur += ch + cssText[i + 1];
      i += 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ';' && depth === 0) {
      flush();
      continue;
    }
    cur += ch;
  }
  flush();
  return out;
}

function emittedStyleText(markup) {
  const m = /\sstyle="([^"]*)"/.exec(markup);
  if (!m) return null;
  return m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
}

test('P1-1: escaped slash before a comment opener cannot hide live @import, url() or behavior in <style>', () => {
  const doc = makeDoc();
  const bs = String.fromCharCode(92);
  const payloads = [
    '@layer a, ' + bs + '/*; @im' + 'port "https://evil.example/x.css"; */',
    '.a { --x: ' + bs + '/*; } .b { fill: url(https://evil.example/p.svg#g); } */',
    '.a { --x: ' + bs + '/*; } .b { fill: url(javascript:alert(1)); } */',
    '.a { --x: ' + bs + '/*; } .b { behavior: url(#ok); } */',
    '@layer a, ' + bs + '2f *; @im' + 'port "https://evil.example/x.css"; */',
    '.a { --x: ' + bs + '2f *; } .b { fill: url(https://evil.example/p.svg#g); } */',
  ];
  for (const css of payloads) {
    const svg = parseSvg(
      doc,
      `<svg viewBox="0 0 24 24"><style>${css}</style><path d="M0 0"/></svg>`,
    );
    const out = serializeSvgNode(svg);
    assert.doesNotMatch(out, /<style|evil\.example|@import|javascript:|behavior/i, css);
    assert.match(out, /<path d="M0 0"\/>/);
  }
  const commentOnly = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.a { fill: red; } /* url(https://evil.example/x) */</style><path d="M0 0"/></svg>',
  );
  assert.match(serializeSvgNode(commentOnly), /<style>\.a \{ fill: red; \}/);
});

test('P1-2: image-set/-webkit-image-set/image/src bare-string URLs in <style> drop the style element', () => {
  const doc = makeDoc();
  const bs = String.fromCharCode(92);
  const payloads = [
    '.a { background-image: image-set("https://evil.example/a.png" 1x); }',
    ".a { background-image: -webkit-image-set('https://evil.example/a.png' 1x); }",
    '.a { fill: image("https://evil.example/a.png"); }',
    '.a { fill: src("https://evil.example/x.svg#f"); }',
    '.a { fill: src(https://evil.example/x.svg#f); }',
    '.a { background-image: image-set("//evil.example/a.png" 2x); }',
    '.a { background-image: image-set("icons/a.svg" 1x); }',
    '.a { background-image: im' + bs + '61 ge-set("https://evil.example/a.png" 1x); }',
    '.a { background-image: image-set("https' + bs + '3a //evil.example/a.png" 1x); }',
    '.a { background-image: image-set("https://evil.example/a.png" 1x; }',
    '.a { background-image: image-set(type("image/png") "https://evil.example/a.png" 1x); }',
  ];
  for (const css of payloads) {
    const svg = parseSvg(
      doc,
      `<svg viewBox="0 0 24 24"><style>${css}</style><path d="M0 0"/></svg>`,
    );
    const out = serializeSvgNode(svg);
    assert.doesNotMatch(out, /<style|evil\.example|icons\/a\.svg/i, css);
  }
  const safe = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.a { background-image: image-set("#grad" 1x); }'
    + '.b { fill: src("data:image/png;base64,iVBORw0KGgo="); }</style><path d="M0 0"/></svg>',
  );
  const safeOut = serializeSvgNode(safe);
  assert.match(safeOut, /image-set\("#grad" 1x\)/);
  assert.match(safeOut, /src\("data:image\/png;base64,iVBORw0KGgo="\)/);
});

test('P1-2: inline style and presentation paint values reject external image-set/image/src URLs', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
    + '<rect width="3" style="background-image: -webkit-image-set(\'https://evil.example/a.png\' 1x)"/>'
    + '<rect width="3" style="background-image: image-set(\'https://evil.example/c.png\' 2x)"/>'
    + '<rect width="3" style="fill: image(\'https://evil.example/i.png\')"/>'
    + '<rect width="3" style="fill: src(\'https://evil.example/x.svg#f\')"/>'
    + '<rect width="3" style="background-image: image-set(\'#grad\' 1x); color: red"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /evil\.example/i);
  assert.equal((out.match(/<rect width="3"\/>/g) || []).length, 4);
  assert.match(out, /<rect width="3" style="background-image: image-set\('#grad' 1x\); color: red"\/>/);

  const attrSvg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" fill="image(\'https://evil.example/i.png\')"/></svg>',
  );
  const attrOut = serializeSvgNode(attrSvg);
  assert.doesNotMatch(attrOut, /evil\.example|fill=/);
  const resolved = serializeSvgNode(svg, {
    resolveStyle: () => ({ fill: 'image-set("https://evil.example/a.png" 1x)' }),
  });
  assert.doesNotMatch(resolved, /evil\.example/);
});

test('P2-2: XML 1.0-invalid control characters are stripped from text and attributes', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><text x="1"></text><path d="M0 0"/></svg>',
  );
  const textEl = svg.childNodes[0];
  textEl.appendChild(doc.createTextNode(
    'x' + String.fromCharCode(0) + 'y' + String.fromCharCode(0x0b) + 'z' + String.fromCharCode(0xfffe),
  ));
  const pathEl = svg.childNodes[1];
  pathEl.setAttribute(
    'data-x',
    'a' + String.fromCharCode(0) + 'b' + String.fromCharCode(0x1f) + 'c' + String.fromCharCode(0xfffe) + 'd',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /<text x="1">xyz<\/text>/);
  assert.match(out, /<path d="M0 0" data-x="abcd"\/>/);
  assert.equal(hasOnlyXml10Chars(out), true);
});

test('P2-2: unpaired surrogates in text or attributes are rejected and svgToDataUrl never throws raw URIError', () => {
  const doc = makeDoc();
  const lone = String.fromCharCode(0xd800);
  const svgText = parseSvg(doc, '<svg viewBox="0 0 24 24"><text>' + lone + '</text></svg>');
  assert.throws(
    () => serializeSvgNode(svgText),
    (err) => err instanceof TypeError && /surrogate/.test(err.message),
  );
  const svgAttr = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0"/></svg>');
  svgAttr.firstChild.setAttribute('data-x', 'a' + lone + 'b');
  assert.throws(
    () => serializeSvgNode(svgAttr),
    (err) => err instanceof TypeError && /surrogate/.test(err.message),
  );
  assert.throws(
    () => svgToDataUrl('<svg>' + lone + '</svg>'),
    (err) => err instanceof TypeError && /surrogate/.test(err.message),
  );
  const pair = String.fromCharCode(0xd83d, 0xde00);
  const svgPair = parseSvg(doc, '<svg viewBox="0 0 24 24"><text>' + pair + '</text></svg>');
  const pairOut = serializeSvgNode(svgPair);
  assert.equal(pairOut.includes(pair), true);
  assert.equal(hasOnlyXml10Chars(pairOut), true);
  assert.equal(svgToDataUrl(pairOut).startsWith('data:image/svg+xml;charset=utf-8,'), true);
});

test('P2-3: trailing backslashes in inline style values cannot swallow following declarations', () => {
  const bs = String.fromCharCode(92);
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><rect width="3"/></svg>');
  const rect = svg.firstChild;
  rect.style.setProperty('--trail', 'x' + bs);
  rect.style.setProperty('color', 'red');
  const out = serializeSvgNode(svg);
  assert.equal(out.includes('--trail'), false);
  assert.match(out, /style="color: red"/);
  assert.deepEqual(parseEmittedStyle(emittedStyleText(out)), [{ prop: 'color', value: 'red' }]);

  const duck = {
    nodeType: 1,
    tagName: 'svg',
    childNodes: [{
      nodeType: 1,
      tagName: 'rect',
      childNodes: [],
      _attrs: new Map([['width', '3'], ['style', '--a: x' + bs + '; color: red']]),
      style: {},
    }],
    _attrs: new Map([['viewBox', '0 0 8 8']]),
    style: {},
  };
  const duckOut = serializeSvgNode(duck);
  assert.match(duckOut, /style="color: red"/);
  assert.deepEqual(parseEmittedStyle(emittedStyleText(duckOut)), [{ prop: 'color', value: 'red' }]);

  const even = parseSvg(doc, '<svg viewBox="0 0 24 24"><rect width="3"/></svg>');
  even.firstChild.style.setProperty('--path', 'C:' + bs + bs);
  even.firstChild.style.setProperty('color', 'red');
  const evenDecls = parseEmittedStyle(emittedStyleText(serializeSvgNode(even)));
  assert.deepEqual(evenDecls.map((d) => d.prop), ['--path', 'color']);
  assert.equal(evenDecls[1].value, 'red');

  const unclosedQuote = {
    nodeType: 1,
    tagName: 'svg',
    childNodes: [{
      nodeType: 1,
      tagName: 'rect',
      childNodes: [],
      _attrs: new Map([['width', '3']]),
      style: { content: '"abc' + bs + '"', color: 'red' },
    }],
    _attrs: new Map([['viewBox', '0 0 8 8']]),
    style: {},
  };
  const quoteDecls = formatDecls(sanitizeStyleDecls(collectInlineDecls(unclosedQuote.childNodes[0])));
  assert.equal(quoteDecls.includes('content'), false);
  assert.equal(quoteDecls, 'color: red');

  const quoteAttr = {
    nodeType: 1,
    tagName: 'svg',
    childNodes: [{
      nodeType: 1,
      tagName: 'rect',
      childNodes: [],
      _attrs: new Map([['width', '3'], ['style', 'content: "abc' + bs + '"; color: red']]),
      style: {},
    }],
    _attrs: new Map([['viewBox', '0 0 8 8']]),
    style: {},
  };
  const quoteOut = serializeSvgNode(quoteAttr);
  assert.equal(quoteOut.includes('content'), false);
  assert.equal(quoteOut.includes('style='), false, quoteOut);

  const escapedCloser = parseSvg(doc, '<svg viewBox="0 0 24 24"><rect width="3"/></svg>');
  escapedCloser.firstChild.style.setProperty('fill', 'url(#a' + bs + ')');
  escapedCloser.firstChild.style.setProperty('color', 'red');
  const closerOut = serializeSvgNode(escapedCloser);
  assert.equal(closerOut.includes('url('), false);
  assert.deepEqual(parseEmittedStyle(emittedStyleText(closerOut)), [{ prop: 'color', value: 'red' }]);
});

test('R3-P1-1: comments inside unquoted url( tokens are literal URL text and drop the style element', () => {
  const doc = makeDoc();
  const bs = String.fromCharCode(92);
  const payloads = [
    'rect { stroke: url(/*); cursor: url(https://evil.example/c.png), auto; } */#x); }',
    '.a { fill: url(/*); background-image: url(https://evil.example/a.png); } */#x); }',
    '.a { fill: url(/*); background-image: url(javascript:alert(1)); } */#x); }',
    '.a { fill: url(/*); behavior: url(https://evil.example/x.htc); } */#x); }',
    '.a { fill: url(/*); -moz-binding: url(https://evil.example/x.xml#x); } */#x); }',
    '.a { fill: u' + bs + '72l(/*); cursor: url(https://evil.example/c.png), auto; } */#x); }',
    '.a { fill: ' + bs + '75rl(/*); cursor: url(https://evil.example/c.png), auto; } */#x); }',
    '.a { fill: ' + bs + '75 rl(/*); cursor: url(https://evil.example/c.png), auto; } */#x); }',
    '.a { fill: ' + bs + '000075rl(/*); cursor: url(https://evil.example/c.png), auto; } */#x); }',
    '.a { fill: ' + bs + '75' + bs + '72' + bs + '6c(/*); cursor: url(https://evil.example/c.png), auto; } */#x); }',
    '.a { fill: url( /*); cursor: url(https://evil.example/c.png), auto; } */#x); }',
  ];
  for (const css of payloads) {
    const svg = parseSvg(
      doc,
      `<svg viewBox="0 0 24 24"><style>${css}</style><rect width="10" height="10"/></svg>`,
    );
    const out = serializeSvgNode(svg);
    assert.doesNotMatch(out, /<style|evil\.example|javascript:|behavior|-moz-binding/i, css);
    assert.match(out, /<rect width="10" height="10"\/>/, css);
  }
  const safe = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.a { fill: url(#ok); } /* url(https://evil.example/x) */</style>'
    + '<path d="M0 0"/></svg>',
  );
  const safeOut = serializeSvgNode(safe);
  assert.match(safeOut, /<style>\.a \{ fill: url\(#ok\); \} \/\* url\(https:\/\/evil\.example\/x\) \*\/<\/style>/);
});

test('R3-P1-2: generic presentation attributes reject external resource functions while safe values survive', () => {
  const doc = makeDoc();
  const bs = String.fromCharCode(92);
  const payloads = [
    ["cursor", "image-set('https://evil.example/cursor.png' 1x, 'https://evil.example/c2.png' 2x)"],
    ["cursor", "-webkit-image-set('https://evil.example/cursor.png' 1x)"],
    ["cursor", '-webkit-image-set(url(https://evil.example/cursor.png) 1x), auto'],
    ["cursor", "image-set(type('image/png') 'https://evil.example/a.png' 1x)"],
    ["filter", "image-set('https://evil.example/a.png' 1x)"],
    ["mask", "image-set('https://evil.example/a.png' 1x)"],
    ["mask-image", "image-set('https://evil.example/a.png' 1x)"],
    ["cursor", "im" + bs + "61 ge-set('https://evil.example/a.png' 1x)"],
  ];
  const rects = payloads.map(([name, value]) => `<rect width="3" ${name}="${value}"/>`).join('');
  const svg = parseSvg(doc, `<svg viewBox="0 0 24 24">${rects}</svg>`);
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /evil\.example|image-set|image\(/i);
  assert.equal((out.match(/<rect width="3"\/>/g) || []).length, payloads.length);

  const safe = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
    + '<rect width="3" cursor="url(#frag), auto"/>'
    + '<rect width="3" cursor="image-set(\'#grad\' 1x), auto"/>'
    + '<rect width="3" cursor="pointer"/>'
    + '<rect width="3" marker-start="url(#arrow)" marker-mid="url(#dot)" marker-end="url(#arrow2)"/>'
    + '<rect width="3" filter="url(#blur)" mask="url(#mask)" data-kind="icon" aria-label="ok"/>'
    + '</svg>',
  );
  const safeOut = serializeSvgNode(safe);
  assert.match(safeOut, /cursor="url\(#frag\), auto"/);
  assert.match(safeOut, /cursor="image-set\('#grad' 1x\), auto"/);
  assert.match(safeOut, /cursor="pointer"/);
  assert.match(safeOut, /marker-start="url\(#arrow\)" marker-mid="url\(#dot\)" marker-end="url\(#arrow2\)"/);
  assert.match(safeOut, /filter="url\(#blur\)" mask="url\(#mask\)" data-kind="icon" aria-label="ok"/);
});

test('R4-P1-1: XML-invalid characters are stripped before CSS scanning so split url()/@import/image-set() tokens cannot form', () => {
  const doc = makeDoc();
  const ff = String.fromCharCode(0x0c);
  const fffe = String.fromCharCode(0xfffe);
  const ffff = String.fromCharCode(0xffff);
  const del = String.fromCharCode(0x7f);
  const fdd0 = String.fromCharCode(0xfdd0);
  const astral = String.fromCodePoint(0x1fffe);

  const stylePayloads = [
    '.a { fill: u' + fffe + 'rl(https://evil.example/style.svg#g); }',
    '.a { fill: u' + ffff + 'rl(https://evil.example/style2.svg#g); }',
    '.a { fill: u' + ff + 'rl(https://evil.example/style3.svg#g); }',
    '.a { fill: u' + del + 'rl(https://evil.example/style4.svg#g); }',
    '.a { fill: u' + fdd0 + 'rl(https://evil.example/style5.svg#g); }',
    '.a { fill: u' + astral + 'rl(https://evil.example/style6.svg#g); }',
    '@im' + ff + 'port "https://evil.example/sheet.css";',
    '.a { background-image: image-' + ff + 'set("https://evil.example/a.png" 1x); }',
    '.a { fill: url("https://evil.example/' + fffe + 'x.svg#g"); }',
  ];
  for (const css of stylePayloads) {
    const svg = parseSvg(
      doc,
      `<svg viewBox="0 0 24 24"><style>${css}</style><path d="M0 0"/></svg>`,
    );
    const out = serializeSvgNode(svg);
    assert.doesNotMatch(out, /<style|evil\.example|@import/i, css);
    assert.match(out, /<path d="M0 0"\/>/, css);
  }
  const safeStyle = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.a { fill: red; } /* keep */</style><path d="M0 0"/></svg>',
  );
  assert.match(
    serializeSvgNode(safeStyle),
    /<style>\.a \{ fill: red; \} \/\* keep \*\/<\/style>/,
  );

  const attrSvg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
    + '<path d="M0 0" fill="u' + fffe + 'rl(https://evil.example/paint.svg#g)"/>'
    + '<path d="M0 0" fill="u' + ff + 'rl(https://evil.example/paint2.svg#g)"/>'
    + '<path d="M0 0" style="fill: u' + fffe + 'rl(https://evil.example/inline.svg#g)"/>'
    + '<path d="M0 0" style="stroke: image-' + ff + 'set(&quot;https://evil.example/inline.png&quot; 1x)"/>'
    + '<rect width="3" cursor="u' + ff + 'rl(https://evil.example/cursor.png), auto"/>'
    + '<rect width="3" cursor="image-' + ff + 'set(&quot;https://evil.example/c.png&quot; 1x), auto"/>'
    + '<rect width="3" cursor="u' + fffe + 'rl(https://evil.example/cursor2.png), auto"/>'
    + '</svg>',
  );
  const attrOut = serializeSvgNode(attrSvg);
  assert.doesNotMatch(attrOut, /evil\.example|image-set|@import/i);
  assert.equal((attrOut.match(/<path d="M0 0"\/>/g) || []).length, 4);
  assert.equal((attrOut.match(/<rect width="3"\/>/g) || []).length, 3);

  const safeAttrs = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
    + '<path d="M0 0" fill="url(#grad)" style="stroke: url(#line)"/>'
    + '<rect width="3" cursor="url(#frag), auto"/>'
    + '<rect width="3" cursor="image-set(\'#grad\' 1x), auto"/>'
    + '</svg>',
  );
  const safeAttrOut = serializeSvgNode(safeAttrs);
  assert.match(
    safeAttrOut,
    /<path d="M0 0" fill="url\(#grad\)" style="stroke: url\(#line\)"\/>/,
  );
  assert.match(safeAttrOut, /cursor="url\(#frag\), auto"/);
  assert.match(safeAttrOut, /cursor="image-set\('#grad' 1x\), auto"/);
});

test('R4-P1-1: opts.color and resolveStyle reject or drop XML-invalid split payloads', () => {
  const doc = makeDoc();
  const ff = String.fromCharCode(0x0c);
  const fffe = String.fromCharCode(0xfffe);
  const ffff = String.fromCharCode(0xffff);
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>');
  for (const color of [
    'u' + fffe + 'rl(https://evil.example/color)',
    'u' + ffff + 'rl(https://evil.example/color2)',
    'u' + ff + 'rl(https://evil.example/color3)',
  ]) {
    assert.throws(() => serializeSvgNode(svg, { color }), /safe CSS color/);
  }
  const out = serializeSvgNode(svg, {
    color: '#123456',
    resolveStyle: () => ({
      fill: 'u' + fffe + 'rl(https://evil.example/rs.svg#g)',
      stroke: 'u' + ff + 'rl(https://evil.example/rs2.svg#g)',
      color: 'u' + fffe + 'rl(https://evil.example/rs3)',
    }),
  });
  assert.doesNotMatch(out, /evil\.example/);
  assert.match(out, /<path d="M0 0" fill="red"\/>/);
  assert.match(out, /color="#123456"/);

  const safe = serializeSvgNode(svg, {
    resolveStyle: () => ({ fill: 'url(#grad)', stroke: 'rgb(1, 2, 3)', color: '#00ff00' }),
  });
  assert.match(safe, /fill="url\(#grad\)" stroke="rgb\(1, 2, 3\)" color="#00ff00"/);
});
