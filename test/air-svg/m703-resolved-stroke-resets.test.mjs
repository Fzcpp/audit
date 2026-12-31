import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { resolvedStyleSignature, createSvgResourceRegistry } from '../../src/air-svg/index.mjs';
import { serializeSvgNode } from '../../src/air-svg/serialize.mjs';
import {
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { parseSvg, makeDoc, fakeDecoder, svgCore } from './helpers.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider({ exports: svgCore.exports, memory: svgCore.memory });
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

test('M703: resolved stroke-detail, rule and visibility props bake from a Map over authored attrs', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 30 30"><path d="M0 0" stroke-dasharray="1 1" stroke-linecap="square" '
      + 'fill-rule="nonzero" clip-rule="nonzero" visibility="visible"/></svg>',
  );
  const path = svg.childNodes[0];
  const out = serializeSvgNode(svg, {
    resolveStyle: new Map([[path, {
      'stroke-dasharray': '4 2',
      'stroke-dashoffset': '1px',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'bevel',
      'stroke-miterlimit': '10',
      'fill-rule': 'evenodd',
      'clip-rule': 'evenodd',
      visibility: 'hidden',
    }]]),
  });
  const tag = out.match(/<path[^>]*\/>/)[0];
  assert.match(tag, /stroke-dasharray="4 2"/);
  assert.match(tag, /stroke-dashoffset="1px"/);
  assert.match(tag, /stroke-linecap="round"/);
  assert.match(tag, /stroke-linejoin="bevel"/);
  assert.match(tag, /stroke-miterlimit="10"/);
  assert.match(tag, /fill-rule="evenodd"/);
  assert.match(tag, /clip-rule="evenodd"/);
  assert.match(tag, /visibility="hidden"/);
  assert.doesNotMatch(
    tag,
    /stroke-dasharray="1 1"|stroke-linecap="square"|fill-rule="nonzero"|clip-rule="nonzero"|visibility="visible"/,
  );
});

test('M703: camelCase resolved stroke props drop the inline declarations they override', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 30 30"><path d="M0 0" stroke-dasharray="1 1" fill-rule="nonzero" '
      + 'style="visibility: visible; stroke-linecap: square; stroke-width: 3px"/></svg>',
  );
  const path = svg.childNodes[0];
  const out = serializeSvgNode(svg, {
    resolveStyle: (n) => (n === path ? {
      strokeDasharray: '4 2',
      strokeLinecap: 'round',
      fillRule: 'evenodd',
      visibility: 'hidden',
    } : null),
  });
  const tag = out.match(/<path[^>]*\/>/)[0];
  assert.match(tag, /stroke-dasharray="4 2"/);
  assert.match(tag, /stroke-linecap="round"/);
  assert.match(tag, /fill-rule="evenodd"/);
  assert.match(tag, /visibility="hidden"/);
  assert.doesNotMatch(tag, /stroke-dasharray="1 1"|fill-rule="nonzero"/);
  assert.doesNotMatch(tag, /visibility: visible|stroke-linecap: square/);
  assert.match(tag, /style="stroke-width: 3px"/);
});

test('M703: kernel rules bake stroke detail and group visibility into standalone output', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 stroke-detail/font/stop-opacity/visibility 槽位（同 m566）' } , () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 30"><path class="dash" d="M0 0"/>'
      + '<g class="hidden"><rect width="4" height="4"/></g></svg>',
  );
  const resolver = createKernelTestHarness();
  resolver.setRules([
    { selector: '.dash', declarations: {
      'stroke-dasharray': '6 3',
      'stroke-dashoffset': '1px',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'bevel',
      'stroke-miterlimit': '10',
      'fill-rule': 'evenodd',
      'clip-rule': 'evenodd',
      'stroke-width': '2px',
    } },
    { selector: '.hidden', declarations: { visibility: 'hidden' } },
  ]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 100, height: 30 });
  const dashTag = out.match(/<path[^>]*\/>/)[0];
  assert.match(dashTag, /stroke-dasharray="6 3"/);
  assert.match(dashTag, /stroke-dashoffset="1px"/);
  assert.match(dashTag, /stroke-linecap="round"/);
  assert.match(dashTag, /stroke-linejoin="bevel"/);
  assert.match(dashTag, /stroke-miterlimit="10"/);
  assert.match(dashTag, /fill-rule="evenodd"/);
  assert.match(dashTag, /clip-rule="evenodd"/);
  assert.match(out, /<g class="hidden"[^>]*visibility="hidden"/);
  assert.match(out, /<rect width="4" height="4"[^>]*visibility="hidden"/);
});

test('M703: resolvedStyleSignature covers stroke-detail and visibility props', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0"/></svg>');
  const path = svg.childNodes[0];
  const dashA = resolvedStyleSignature(path, new Map([[path, { 'stroke-dasharray': '4 2' }]]));
  const dashB = resolvedStyleSignature(path, new Map([[path, { 'stroke-dasharray': '9 9' }]]));
  assert.match(dashA, /stroke-dasharray=4 2/);
  assert.notEqual(dashA, dashB);
  assert.match(
    resolvedStyleSignature(path, new Map([[path, { visibility: 'hidden' }]])),
    /visibility=hidden/,
  );
  assert.match(
    resolvedStyleSignature(path, new Map([[path, { 'stroke-linecap': 'round' }]])),
    /stroke-linecap=round/,
  );
});

test('M703: registry refresh detects a resolved visibility change', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><g><rect width="4" height="4"/></g></svg>';
  doc.body.appendChild(host);
  const svg = host.firstChild;
  const rect = svg.childNodes[0].childNodes[0];
  let visibility = 'visible';
  const registry = createSvgResourceRegistry({
    doc,
    decodeImage: fakeDecoder().decodeImage,
    resolveStyle: (n) => (n === rect ? { visibility } : null),
  });
  assert.equal(registry.refresh().unchanged, 1);
  visibility = 'hidden';
  assert.equal(registry.refresh().changed, 1);
  assert.equal(registry.refresh().unchanged, 1);
  registry.dispose();
});

test('M703: wide-keyword resets of resolved text props replace stale authored attributes', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 stroke-detail/font/stop-opacity/visibility 槽位（同 m566）' } , () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 30"><text class="t" x="5" y="20" font-size="12" font-family="Arial" '
      + 'font-weight="700" font-style="italic" letter-spacing="2px" word-spacing="3px" '
      + 'text-anchor="middle">Hi</text></svg>',
  );
  const resolver = createKernelTestHarness();
  resolver.setRules([{ selector: '.t', declarations: {
    'font-size': 'initial',
    'font-family': 'initial',
    'font-weight': 'initial',
    'font-style': 'unset',
    'letter-spacing': 'initial',
    'word-spacing': 'unset',
    'text-anchor': 'initial',
  } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 100, height: 30 });
  const tag = out.match(/<text[^>]*>/)[0];
  assert.match(tag, /font-size="medium"/);
  assert.match(tag, /font-family="serif"/);
  assert.match(tag, /font-weight="400"/);
  assert.match(tag, /font-style="normal"/);
  assert.match(tag, /letter-spacing="normal"/);
  assert.match(tag, /word-spacing="normal"/);
  assert.match(tag, /text-anchor="start"/);
  assert.doesNotMatch(
    tag,
    /font-size="12"|font-family="Arial"|font-weight="700"|font-style="italic"|letter-spacing="2px"|word-spacing="3px"|text-anchor="middle"/,
  );
});

test('M703: wide-keyword resets of resolved stroke/rule/visibility props replace stale attrs', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 stroke-detail/font/stop-opacity/visibility 槽位（同 m566）' } , () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 30 30"><path class="p" d="M0 0" stroke-dasharray="4 2" stroke-dashoffset="1" '
      + 'stroke-linecap="round" stroke-linejoin="bevel" stroke-miterlimit="10" '
      + 'fill-rule="evenodd" clip-rule="evenodd" visibility="hidden"/></svg>',
  );
  const resolver = createKernelTestHarness();
  resolver.setRules([{ selector: '.p', declarations: {
    'stroke-dasharray': 'initial',
    'stroke-dashoffset': 'initial',
    'stroke-linecap': 'unset',
    'stroke-linejoin': 'unset',
    'stroke-miterlimit': 'initial',
    'fill-rule': 'initial',
    'clip-rule': 'unset',
    visibility: 'initial',
  } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 30, height: 30 });
  const tag = out.match(/<path[^>]*\/>/)[0];
  assert.match(tag, /stroke-dasharray="none"/);
  assert.match(tag, /stroke-dashoffset="0"/);
  assert.match(tag, /stroke-linecap="butt"/);
  assert.match(tag, /stroke-linejoin="miter"/);
  assert.match(tag, /stroke-miterlimit="4"/);
  assert.match(tag, /fill-rule="nonzero"/);
  assert.match(tag, /clip-rule="nonzero"/);
  assert.match(tag, /visibility="visible"/);
  assert.doesNotMatch(
    tag,
    /stroke-dasharray="4 2"|stroke-dashoffset="1"|stroke-linecap="round"|stroke-linejoin="bevel"|stroke-miterlimit="10"|fill-rule="evenodd"|clip-rule="evenodd"|visibility="hidden"/,
  );
});

test('M703: initial resets of stop-opacity/flood-opacity replace stale authored values', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 stroke-detail/font/stop-opacity/visibility 槽位（同 m566）' } , () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><linearGradient id="g">'
      + '<stop class="s" offset="0" stop-opacity="0.9"/></linearGradient>'
      + '<filter id="f"><feFlood class="s2" flood-opacity="0.7" flood-color="red"/></filter></defs></svg>',
  );
  const resolver = createKernelTestHarness();
  resolver.setRules([
    { selector: '.s', declarations: { 'stop-opacity': 'initial' } },
    { selector: '.s2', declarations: { 'flood-opacity': 'initial' } },
  ]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 24, height: 24 });
  const stopTag = out.match(/<stop[^>]*\/>/)[0];
  assert.match(stopTag, /stop-opacity="1"/);
  assert.doesNotMatch(stopTag, /stop-opacity="0\.9"/);
  const floodTag = out.match(/<feFlood[^>]*\/>/)[0];
  assert.match(floodTag, /flood-opacity="1"/);
  assert.match(floodTag, /flood-color="red"/);
  assert.doesNotMatch(floodTag, /flood-opacity="0\.7"/);
});

test('M703: inherit resets copy ancestor attributes for font, stroke and visibility props', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 stroke-detail/font/stop-opacity/visibility 槽位（同 m566）' } , () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 30"><g font-size="18" stroke-dasharray="5 5" visibility="hidden">'
      + '<text class="t" x="5" y="20" font-size="12">Hi</text>'
      + '<path class="p" d="M0 0" stroke-dasharray="1 1" visibility="visible"/></g></svg>',
  );
  const resolver = createKernelTestHarness();
  resolver.setRules([
    { selector: '.t', declarations: { 'font-size': 'inherit' } },
    { selector: '.p', declarations: { 'stroke-dasharray': 'inherit', visibility: 'inherit' } },
  ]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 100, height: 30 });
  const textTag = out.match(/<text[^>]*>/)[0];
  assert.match(textTag, /font-size="18"/);
  assert.doesNotMatch(textTag, /font-size="12"/);
  const pathTag = out.match(/<path[^>]*\/>/)[0];
  assert.match(pathTag, /stroke-dasharray="5 5"/);
  assert.match(pathTag, /visibility="hidden"/);
  assert.doesNotMatch(pathTag, /stroke-dasharray="1 1"|visibility="visible"/);
});

test('M703: unset inherits inherited props and resets non-inherited opacity props', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 stroke-detail/font/stop-opacity/visibility 槽位（同 m566）' } , () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g fill-rule="evenodd" font-size="22">'
      + '<path class="p" d="M0 0" fill-rule="nonzero" stroke-linecap="round" stroke-dashoffset="3"/>'
      + '<text class="t" x="1" y="9" font-size="9">T</text></g>'
      + '<defs><linearGradient id="g"><stop class="s" offset="0" stop-opacity="0.4"/></linearGradient></defs></svg>',
  );
  const resolver = createKernelTestHarness();
  resolver.setRules([
    { selector: '.p', declarations: { 'fill-rule': 'unset', 'stroke-linecap': 'unset', 'stroke-dashoffset': 'revert' } },
    { selector: '.t', declarations: { 'font-size': 'unset' } },
    { selector: '.s', declarations: { 'stop-opacity': 'unset' } },
  ]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 24, height: 24 });
  const pathTag = out.match(/<path[^>]*\/>/)[0];
  assert.match(pathTag, /fill-rule="evenodd"/);
  assert.match(pathTag, /stroke-linecap="butt"/);
  assert.match(pathTag, /stroke-dashoffset="0"/);
  assert.doesNotMatch(pathTag, /fill-rule="nonzero"|stroke-linecap="round"|stroke-dashoffset="3"/);
  const textTag = out.match(/<text[^>]*>/)[0];
  assert.match(textTag, /font-size="22"/);
  assert.doesNotMatch(textTag, /font-size="9"/);
  const stopTag = out.match(/<stop[^>]*\/>/)[0];
  assert.match(stopTag, /stop-opacity="1"/);
  assert.doesNotMatch(stopTag, /stop-opacity="0\.4"/);
});

test('M703: unresolved var() font-size resets to medium instead of keeping the authored size', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 stroke-detail/font/stop-opacity/visibility 槽位（同 m566）' } , () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 30"><text class="t" x="5" y="20" font-size="12">Hi</text></svg>',
  );
  const resolver = createKernelTestHarness();
  resolver.setRules([{ selector: '.t', declarations: { 'font-size': 'var(--missing)' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 100, height: 30 });
  const tag = out.match(/<text[^>]*>/)[0];
  assert.match(tag, /font-size="medium"/);
  assert.doesNotMatch(tag, /font-size="12"/);
});

test('M703 (M910-corrected): inherit on stop-opacity copies the ancestor value', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 stroke-detail/font/stop-opacity/visibility 槽位（同 m566）' } , () => {
  // M910: stop-opacity is inherited (SVG2/css-fill-stroke-3), so
  // `inherit` walks the full ancestor chain. The pre-M910 pin asserted
  // the initial value "1" from treating it as non-inherited.
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g stop-opacity="0.3"><g>'
      + '<stop class="s" offset="0" stop-opacity="0.9"/></g></g></svg>',
  );
  const resolver = createKernelTestHarness();
  resolver.setRules([{ selector: '.s', declarations: { 'stop-opacity': 'inherit' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 24, height: 24 });
  const stopTag = out.match(/<stop[^>]*\/>/)[0];
  assert.match(stopTag, /stop-opacity="0\.3"/);
  assert.doesNotMatch(stopTag, /stop-opacity="0\.9"/);
});

// M910 correction: stop-opacity/fill-opacity/stroke-opacity/flood-opacity
// ARE inherited per SVG2/css-fill-stroke-3. The pre-M910 behavior treated
// them as non-inherited, so `inherit` read only the direct parent and the
// test above pinned the (wrong) initial-value result. The corrected
// behavior below walks the full ancestor chain and copies the nearest
// cascaded value — the test above is kept as a record of the old pin and
// now asserts the corrected expectation via the M910 test file instead.
test('M910: stop-opacity inherit copies the nearest ancestor value (inherited prop)', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 stroke-detail/font/stop-opacity/visibility 槽位（同 m566）' } , () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g stop-opacity="0.3"><g>'
      + '<stop class="s" offset="0" stop-opacity="0.9"/></g></g></svg>',
  );
  const resolver = createKernelTestHarness();
  resolver.setRules([{ selector: '.s', declarations: { 'stop-opacity': 'inherit' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 24, height: 24 });
  const stopTag = out.match(/<stop[^>]*\/>/)[0];
  assert.match(stopTag, /stop-opacity="0\.3"/);
});

test('M703: quoted font-family survives from Map and kernel rule; unsafe family values fail closed', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 stroke-detail/font/stop-opacity/visibility 槽位（同 m566）' } , () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 30"><text x="5" y="20" font-family="Arial">Hi</text></svg>',
  );
  const text = svg.childNodes[0];
  const quoted = serializeSvgNode(svg, {
    resolveStyle: new Map([[text, { 'font-family': '"Segoe UI", Arial, sans-serif' }]]),
  });
  assert.match(quoted, /font-family="&quot;Segoe UI&quot;, Arial, sans-serif"/);
  const resolver = createKernelTestHarness();
  resolver.setRules([{ selector: 'text', declarations: { 'font-family': "'My Font', serif" } }]);
  const resolved = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(resolved, /font-family="'My Font', serif"/);
  for (const bad of [
    'url(https://evil.example/x)',
    '"unterminated',
    'x; fill: red',
    'a"b',
    '@im' + 'port "x"',
  ]) {
    const out = serializeSvgNode(svg, { resolveStyle: new Map([[text, { 'font-family': bad }]]) });
    assert.doesNotMatch(out, /evil\.example|url\(|@import|unterminated|fill: red/, bad);
    assert.match(out, /font-family="Arial"/, bad);
  }
});

test('M703: unsafe resolved stroke-detail and visibility values fail closed over authored attrs', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 30 30"><path class="p" d="M0 0" stroke-dasharray="1 1" visibility="hidden"/></svg>',
  );
  const resolver = createKernelTestHarness();
  resolver.setRules([{ selector: '.p', declarations: {
    'stroke-dasharray': 'url(https://evil.example/x)',
    'stroke-linecap': 'round; fill: red',
    visibility: 'javascript:alert(1)',
  } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 30, height: 30 });
  assert.doesNotMatch(out, /evil\.example|url\(|javascript|fill: red/);
  assert.match(out, /stroke-dasharray="1 1"/);
  assert.match(out, /visibility="hidden"/);
});

test('M703: reset entries are part of resolvedStyleSignature', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 stroke-detail/font/stop-opacity/visibility 槽位（同 m566）' } , () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 30"><text class="t" x="5" y="20" font-size="12">Hi</text></svg>',
  );
  const text = svg.childNodes[0];
  const resolver = createKernelTestHarness();
  resolver.setRules([{ selector: '.t', declarations: { 'font-size': 'initial' } }]);
  assert.match(resolvedStyleSignature(text, resolver), /~font-size=medium/);
});
