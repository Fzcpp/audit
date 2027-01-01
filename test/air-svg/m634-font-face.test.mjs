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

test('M634: <style> keeps embedded @font-face data:font sources', () => {
  const cases = [
    '@font-face{font-family:F;src:url(data:font/woff2;base64,d09GMgAB)}',
    '@font-face{font-family:F;src:url(data:font/woff;base64,d09GMgAB)}',
    '@font-face{font-family:F;src:url(data:font/ttf;base64,AAEAAA==)}',
    '@font-face{font-family:F;src:url(data:font/otf;base64,T1RUTw==)}',
    '@font-face{font-family:F;src:url(data:application/font-woff2;base64,d09GMgAB)}',
    '@font-face{font-family:F;src:url(data:application/font-woff;base64,d09G)}',
    '@font-face{font-family:F;src:url(data:application/x-font-ttf;base64,AAEAAA==)}',
    '@font-face{font-family:F;src:url("data:font/woff2;base64,d09GMgAB")}',
    "@font-face{font-family:F;src:url('data:font/woff2;base64,d09GMgAB')}",
    '@font-face{font-family:F;src:url(DATA:FONT/WOFF2;base64,d09GMgAB)}',
    '@font-face{font-family:F;src:url(data:font/woff2;base64,d09GMg==) format("woff2"), url(data:application/font-woff;base64,d09G) format("woff")}',
    '@font-face{font-family:F;src:url(data:font/woff2;base64,d09GMgAB)} .a{fill:red}',
  ];
  for (const css of cases) {
    const out = styleOut(css);
    assert.match(out, /<style>/, css);
    assert.ok(out.includes(css), css);
  }
});

test('M634: <style> still drops external, script and non-font data sources', () => {
  const cases = [
    '@font-face{font-family:F;src:url(https://evil.example/f.woff2)}',
    '@font-face{font-family:F;src:url(http://evil.example/f.woff2)}',
    '@font-face{font-family:F;src:url(//evil.example/f.woff2)}',
    '@font-face{font-family:F;src:url(fonts/f.woff2)}',
    '@font-face{font-family:F;src:url(data:text/html;base64,PHNjcmlwdD4=)}',
    '@font-face{font-family:F;src:url(data:application/javascript;base64,YWxlcnQoMSk=)}',
    '@font-face{font-family:F;src:url(data:font/woff2;base64,d09G)} @import url(https://evil.example/x.css);',
    '@font-face{font-family:F;src:url(data:font/woff2;base64,d09G)} .a{fill:url(https://evil.example/p.png)}',
  ];
  for (const css of cases) {
    const out = styleOut(css);
    assert.doesNotMatch(out, /<style/, css);
  }
});

test('M634: data:font stays rejected outside <style> (inline style and paint attributes)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
      + '<rect width="3" style="fill:url(data:font/woff2;base64,d09GMgAB)"/>'
      + '<rect width="3" fill="url(data:font/woff2;base64,d09GMgAB)"/>'
      + '<image href="data:font/woff2;base64,d09GMgAB" width="3" height="3"/>'
      + '</svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.doesNotMatch(out, /data:font/);
});
