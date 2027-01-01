import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { makeDoc, parseSvg, svgCore } from './helpers.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { createInlineCoreAdapter, getInlineCoreAdapterProvider, setInlineCoreAdapterProvider } from '../../src/air-vnode/inline-core-adapter.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();
const inlineCoreAdapter = createInlineCoreAdapter({ exports: svgCore.exports, memory: svgCore.memory });

before(() => {
  setInlineCoreAdapterProvider(inlineCoreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

function styleOut(css) {
  const doc = makeDoc();
  const svg = parseSvg(doc, `<svg viewBox="0 0 24 24"><style>${css}</style><text x="1" y="9">T</text></svg>`);
  return serializeSvgNode(svg, { width: 24, height: 24 });
}

test('M646: <style> keeps bare (non-base64) @font-face data URLs', () => {
  const cases = [
    '@font-face{font-family:F;src:url(data:font/woff2,d09GMgAB)}',
    '@font-face{font-family:F;src:url(data:font/ttf,%00%01%02AAEAAA==)}',
    '@font-face{font-family:F;src:url(data:application/font-woff2,d09GMgAB)}',
    '@font-face{font-family:F;src:url(data:application/x-font-woff2,d09GMgAB)}',
    '@font-face{font-family:F;src:url(DATA:FONT/WOFF2,d09GMgAB)}',
    "@font-face{font-family:F;src:url('data:font/woff2,d09GMgAB')}",
    '@font-face{font-family:F;src:url("data:application/font-woff,d09G")}',
    '@font-face{font-family:F;src:url(data:font/woff2,d09GMgAB) format("woff2")} .a{fill:red}',
    '@font-face{font-family:F;src:url(data:font/ttf;base64,AAEAAA==),url(data:font/woff2,d09GMgAB)}',
  ];
  for (const css of cases) {
    const out = styleOut(css);
    assert.match(out, /<style>/, css);
    assert.ok(out.includes(css), css);
  }
});

test('M646: <style> still drops script-smuggled bare data font URLs', () => {
  const cases = [
    '@font-face{font-family:F;src:url(data:font/woff2;charset=javascript:alert(1))}',
    '@font-face{font-family:F;src:url(data:font/,d09G)} .a{fill:red}',
    '@font-face{font-family:F;src:url(data:font/woff2,d09G)} @import url(https://evil.example/x.css);',
  ];
  for (const css of cases) {
    const out = styleOut(css);
    assert.doesNotMatch(out, /<style/, css);
  }
});

test('M646: bare data:font stays rejected outside <style>', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
      + '<rect width="3" style="fill:url(data:font/woff2,d09GMgAB)"/>'
      + '<rect width="3" fill="url(data:font/woff2,d09GMgAB)"/>'
      + '<image href="data:font/woff2,d09GMgAB" width="3" height="3"/>'
      + '</svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.doesNotMatch(out, /data:font/);
});

test('M646: <use> shadow currentColor stays document-order (pinned, spec decision pending)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color:red">'
      + '<defs><path id="i" d="M0 0" fill="currentColor"/></defs>'
      + '<use href="#i" style="color:blue"/>'
      + '</svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  // Document-order bake today: the defs path takes the root color; the
  // use-instance color cannot reach it. Changing this needs a spec for
  // shadow-tree paint inheritance (see M646 report U1 note).
  assert.match(out, /<path id="i" d="M0 0" fill="red"\/>/);
  assert.match(out, /<use href="#i" style="color: blue"\/>/);
});
