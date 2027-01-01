import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { createInlineCoreAdapter, getInlineCoreAdapterProvider, setInlineCoreAdapterProvider } from '../../src/air-vnode/inline-core-adapter.mjs';
import { parseSvg, makeDoc, svgCore } from './helpers.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();
const inlineCoreAdapter = createInlineCoreAdapter({ exports: svgCore.exports, memory: svgCore.memory });

before(() => {
  setInlineCoreAdapterProvider(inlineCoreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

test('M674: presentation fill/stroke with external url() and fallback recover the fallback paint', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color:#123456">'
      + '<rect width="3" height="3" fill="url(https://ext.example/a.svg#g) #ff8800" stroke="url(icons.svg#g) none"/>'
      + '<circle r="2" fill="url(//cdn.example/g.svg#g) currentColor"/>'
      + '<ellipse rx="2" ry="2" fill="url(&quot;https://ext.example/q.svg#g&quot;) rgb(10, 20, 30)"/>'
      + '<path d="M0 0" fill="url(\'#local\') #0000ff"/>'
      + '</svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.match(out, /<rect width="3" height="3" fill="#ff8800" stroke="none"\/>/);
  assert.match(out, /<circle r="2" fill="#123456"\/>/);
  assert.match(out, /<ellipse rx="2" ry="2" fill="rgb\(10, 20, 30\)"\/>/);
  assert.match(out, /<path d="M0 0" fill="url\('#local'\) #0000ff"\/>/);
  assert.doesNotMatch(out, /ext\.example|icons\.svg|cdn\.example/);
});

test('M674: inline style fallback recovery keeps !important and sibling declarations', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" height="3" '
      + 'style="fill: url(https://ext.example/a.svg#g) rgba(1, 2, 3, 0.5) !important; '
      + 'stroke:url(https://ext.example/s.svg) hsl(120, 50%, 50%); opacity: 0.5; '
      + 'background-image: url(https://ext.example/bg.png) red"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.match(out, /style="fill: rgba\(1, 2, 3, 0\.5\) !important; stroke: hsl\(120, 50%, 50%\); opacity: 0\.5"/);
  assert.doesNotMatch(out, /ext\.example|background-image/);
});

test('M674: <style> fill/stroke rules with external url() keep the rule with its fallback and sibling rules', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color:#00ff00">'
      + '<style>.a { fill: url(https://ext.example/a.svg#g) #ff8800; stroke: url(icons.svg) currentColor !important } '
      + '.b { fill: #445566 }</style>'
      + '<rect class="a b" width="5" height="5"/><rect class="b" width="5" height="5"/>'
      + '</svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.ok(out.includes('<style>.a { fill: #ff8800; stroke: currentColor !important } .b { fill: #445566 }</style>'), out);
  assert.doesNotMatch(out, /ext\.example|icons\.svg/);
});

test('M674: <style> fallback rewrite handles media queries and does not touch other properties', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
      + '<style>@media (min-width: 10px) { .m { fill: url(https://ext.example/m.svg) #abc !important; stroke: url(https://ext.example/s.svg) var(--sc, red) } }</style>'
      + '<rect class="m" width="5" height="5"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.ok(out.includes('<style>@media (min-width: 10px) { .m { fill: #abc !important; stroke: var(--sc, red) } }</style>'));
  assert.doesNotMatch(out, /ext\.example/);
});

test('M674: resolveStyle values recover paint fallback and override authored paint', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><linearGradient id="g"><stop offset="0" stop-color="#111"/></linearGradient></defs>'
      + '<path class="icon" d="M0 0" fill="red" stroke="blue"/></svg>',
  );
  const path = svg.childNodes[1];
  const mapOut = serializeSvgNode(svg, {
    resolveStyle: new Map([[path, {
      fill: 'url(https://ext.example/p.svg#g) #00ff00',
      stroke: 'url(https://ext.example/s.svg) currentColor',
    }]]),
  });
  assert.match(mapOut, /<path class="icon" d="M0 0" fill="#00ff00" stroke="#000000"\/>/);
  assert.doesNotMatch(mapOut, /ext\.example/);
});

test('M674: kernel rules recover paint fallback and override authored paint', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 SVG fill/stroke 槽位（同 m566）' }, () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><linearGradient id="g"><stop offset="0" stop-color="#111"/></linearGradient></defs>'
      + '<path class="icon" d="M0 0" fill="red" stroke="blue"/></svg>',
  );
  const h = createKernelTestHarness([{
    selector: '.icon',
    declarations: {
      fill: 'url(https://ext.example/p.svg#g) #123456',
      stroke: 'url(https://ext.example/s.svg) #abcdef',
    },
  }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const ruleOut = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(ruleOut, /<path class="icon" d="M0 0" fill="#123456" stroke="#abcdef" color="rgb\(0, 0, 0\)"\/>/);
    assert.doesNotMatch(ruleOut, /fill="red"|ext\.example/);
  } finally {
    h.dispose();
  }
});

test('M674: local fragment and data:image url() paint values with fallback stay unchanged', () => {
  const doc = makeDoc();
  const payload = 'data:image/png;base64,iVBORw0KGgo=';
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><linearGradient id="g"/></defs>'
      + '<rect width="3" fill="url(#g) #ff8800" style="stroke: url(\'#g\') #00ff00"/>'
      + `<rect width="3" fill="url(${payload}) #ff8800"/>`
      + '<style>.k { fill: url(#g) #ff8800; }</style>'
      + '</svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.ok(out.includes('fill="url(#g) #ff8800"'));
  assert.ok(out.includes('stroke: url(&#x27;#g&#x27;) #00ff00') || out.includes("stroke: url('#g') #00ff00"));
  assert.ok(out.includes(`fill="url(${payload}) #ff8800"`));
  assert.ok(out.includes('<style>.k { fill: url(#g) #ff8800; }</style>'));
});

test('M674: bare external url(), invalid fallbacks and non-paint properties still fail closed', () => {
  const doc = makeDoc();
  const badValues = [
    'url(https://ext.example/a.svg#g)',
    'url(https://ext.example/a.svg#g) url(https://other.example/b.svg#g)',
    'url(https://ext.example/a.svg#g) inherit',
    'url(https://ext.example/a.svg#g) initial',
    'url(https://ext.example/a.svg#g) #ff8800 extra',
    'url(https://ext.example/a.svg#g) #ff8800zz',
    'url(https://ext.example/a.svg#g) expression(alert(1))',
    'url(https://ext.example/a.svg#g) javascript:alert(1)',
    'url(https://ext.example/a.svg#g',
    'url(https://ext.example/a.svg#g) linear-gradient(red, blue)',
  ];
  for (const v of badValues) {
    const svg = parseSvg(
      doc,
      '<svg viewBox="0 0 24 24">'
        + `<rect width="3" fill="${v.replace(/"/g, '&quot;')}" style="stroke:${v.replace(/"/g, '&quot;')}"/>`
        + `<style>.b{fill:${v}} .sib{fill:#123456}</style>`
        + '</svg>',
    );
    const out = serializeSvgNode(svg, {
      width: 24,
      height: 24,
      resolveStyle: new Map([[svg.childNodes[1], { fill: v }]]),
    });
    assert.doesNotMatch(out, /ext\.example|other\.example|url\(/, v);
    assert.doesNotMatch(out, /<style/, v);
    assert.match(out, /<rect width="3"\/>/, v);
  }
});

test('M674: escaped/comment-obfuscated external paint URLs recover safely without leaking the URL', () => {
  const doc = makeDoc();
  const bs = String.fromCharCode(92);
  const obfuscated = [
    `u${bs}72l(https://ext.example/a.svg) #112233`,
    `u${bs}72 l(https://ext.example/a.svg) #112233`,
    'url(/*c*/https://ext.example/a.svg) #112233',
  ];
  for (const v of obfuscated) {
    const svg = parseSvg(
      doc,
      `<svg viewBox="0 0 24 24"><rect width="3" fill="${v}" style="stroke:${v}"/>`
        + `<style>.o{fill:${v}} .sib{fill:#445566}</style></svg>`,
    );
    const out = serializeSvgNode(svg, { width: 24, height: 24 });
    assert.doesNotMatch(out, /ext\.example|https:|url\(/, v);
    assert.match(out, /<rect width="3" fill="#112233" style="stroke: #112233"\/>/, v);
    assert.match(out, /<style>\.o\{fill: #112233\s*\} \.sib\{fill:#445566\}<\/style>/, v);
  }
  const badUrlToken = 'url( /*c*/ https://ext.example/a.svg ) #112233';
  const badSvg = parseSvg(
    doc,
    `<svg viewBox="0 0 24 24"><rect width="3" fill="${badUrlToken}"/>`
      + `<style>.o{fill:${badUrlToken}}</style></svg>`,
  );
  const badOut = serializeSvgNode(badSvg, { width: 24, height: 24 });
  assert.doesNotMatch(badOut, /ext\.example|url\(|<style/);
  assert.match(badOut, /<rect width="3"\/>/);
});

test('M674: non-paint properties and @import in <style> are never laundered through fallback recovery', () => {
  const doc = makeDoc();
  const atImportRule = ['@im' + 'port', '"https://ext.example/x.css";'].join(' ');
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
      + '<rect width="3" fill="url(https://ext.example/a.svg) red" filter="url(https://ext.example/f.svg) #ff0000" '
      + 'style="background-image: url(https://ext.example/b.png) red; cursor: url(https://ext.example/c.cur) red"/>'
      + `<style>${atImportRule} .a { fill: url(https://ext.example/a.svg) red }</style>`
      + '</svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.doesNotMatch(out, /ext\.example|background-image|cursor|filter|url\(/);
  assert.doesNotMatch(out, /<style/);
  assert.match(out, /<rect width="3" fill="red"\/>/);
});

test('M674: large stylesheet and deep var() fallback stay bounded and linear', () => {
  const doc = makeDoc();
  const rules = [];
  for (let i = 0; i < 2000; i += 1) {
    const hex = (i + 1).toString(16).padStart(6, '0');
    rules.push(`.c${i} { color: red; fill: url(https://ext.example/a${i}.svg) #${hex} }`);
  }
  const nestedFallback = `${'var(--a, '.repeat(40)}#abcdef${')'.repeat(40)}`;
  rules.push(`.deep { stroke: url(https://ext.example/d.svg) ${nestedFallback} }`);
  const svg = parseSvg(
    doc,
    `<svg viewBox="0 0 24 24"><style>${rules.join('')}</style><rect class="c0 deep" width="3"/></svg>`,
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.doesNotMatch(out, /ext\.example|url\(/);
  assert.match(out, /<style>\.c0 \{ color: red; fill: #000001 \}/);
  assert.ok(out.includes(`stroke: ${nestedFallback}`), 'deep var() fallback kept without truncation');
});
