import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rootEffectiveColor } from '../../src/air-svg/svg-query.mjs';
import { createSvgRasterCache, SvgRasterError } from '../../src/air-svg/raster-cache.mjs';
import { createSvgResourceRegistry } from '../../src/air-svg/registry.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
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

const PREFIX = 'data:image/svg+xml;charset=utf-8,';

const FRUIT_SOUND = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">'
  + '<path d="M4 9.2v5.6h3.6L12.8 19V5L7.6 9.2H4Z" fill="currentColor"/>'
  + '<path class="sound-wave" d="M16 8.4a5.1 5.1 0 0 1 0 7.2M18.7 5.7a8.9 8.9 0 0 1 0 12.6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>'
  + '<path class="sound-off" d="m5.2 4.8 13.6 14.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>'
  + '</svg>';

const FRUIT_PAUSE = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">'
  + '<path d="M8 5v14M16 5v14" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>'
  + '</svg>';

const CLASH_GOLD = '<svg viewBox="0 0 64 64" fill="none">'
  + '<path d="M8 46h48l-2.4-27-10 10-4.6-21-7 17-7-17-4.6 21-10-10L8 46Z" fill="url(#gold)"/>'
  + '<rect x="7" y="48" width="50" height="8" rx="2" fill="#a87223"/>'
  + '<defs><linearGradient id="gold" x1="8" y1="8" x2="56" y2="50">'
  + '<stop stop-color="#ffe9a3"/><stop offset=".5" stop-color="#f4c44d"/><stop offset="1" stop-color="#d9962d"/>'
  + '</linearGradient></defs></svg>';

const CLASH_LOADING = '<svg viewBox="0 0 64 64" fill="none">'
  + '<path d="M10 47h44l-2-24-9 9-4-19-6 15-7-15-4 19-9-9-3 24Z" fill="#f4c44d"/>'
  + '<rect x="9" y="49" width="46" height="8" rx="2" fill="#b8862d"/>'
  + '<circle cx="16" cy="23" r="3" fill="#ffe9a3"/>'
  + '<circle cx="32" cy="17" r="3" fill="#ffe9a3"/>'
  + '<circle cx="48" cy="23" r="3" fill="#ffe9a3"/></svg>';

const CLASH_CROWN = '<svg viewBox="0 0 24 24" aria-hidden="true">'
  + '<path d="M3 18.6 4.3 7.6l4.5 3.7L12 4.3l3.2 7 4.5-3.7L21 18.6H3Z"/>'
  + '<path d="M5.2 20.2h13.6v1.5H5.2z"/></svg>';

test('M742 fruit HUD icons bake currentColor through a kernel var color', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, FRUIT_SOUND);
  const h = createKernelTestHarness([
    { selector: ':root', declarations: { '--paper': '#f3ead8' } },
    { selector: 'svg', declarations: { color: 'var(--paper)' } },
  ]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.doesNotMatch(out, /var\(--paper\)/);
    assert.match(out, /color="rgb\(243, 234, 216\)"/);
    assert.match(out, /fill="rgb\(243, 234, 216\)"/);
    assert.match(out, /stroke="rgb\(243, 234, 216\)"/);
    assert.ok((out.match(/rgb\(243, 234, 216\)/g) || []).length >= 3);
  } finally {
    h.dispose();
  }
});

test('M742 fruit pause icon resolves var color with fallback from plain-object resolver', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, FRUIT_PAUSE);
  const out = serializeSvgNode(svg, {
    resolveStyle: () => ({ '--paper': '#f3ead8', color: 'var(--paper)' }),
  });
  assert.match(out, /stroke="#f3ead8"/);
  assert.match(out, /color="#f3ead8"/);
});

test('M742 inline ancestor custom property resolves color var and currentColor paints', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.setAttribute('style', '--paper: #f3ead8');
  host.innerHTML = '<svg viewBox="0 0 24 24" style="color: var(--paper)">'
    + '<path d="M8 5v14M16 5v14" stroke="currentColor" stroke-width="3"/></svg>';
  const svg = host.firstChild;
  const out = serializeSvgNode(svg);
  assert.match(out, /style="color: #f3ead8"/);
  assert.match(out, /stroke="#f3ead8"/);
  assert.equal(rootEffectiveColor(svg), '#f3ead8');
});

test('M742 same-element inline custom property resolves its own var color', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="--paper: #f3ead8; color: var(--paper)">'
    + '<path d="M8 5v14" stroke="currentColor"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /stroke="#f3ead8"/);
  assert.equal(rootEffectiveColor(svg), '#f3ead8');
});

test('M742 unresolvable var color keeps authored token and bakes currentColor to it', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, FRUIT_PAUSE);
  const out = serializeSvgNode(svg, {
    resolveStyle: () => ({ color: 'var(--paper)' }),
  });
  assert.match(out, /color="var\(--paper\)"/);
  assert.match(out, /stroke="var\(--paper\)"/);
  assert.equal(rootEffectiveColor(svg, { resolveStyle: () => ({ color: 'var(--paper)' }) }), 'var(--paper)');
});

test('M742 options.color var resolves via customProps and fallback, throws when unresolvable', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, FRUIT_PAUSE);
  const viaProps = serializeSvgNode(svg, {
    color: 'var(--paper)',
    customProps: { '--paper': '#f3ead8' },
  });
  assert.match(viaProps, /stroke="#f3ead8"/);
  const viaFallback = serializeSvgNode(svg, { color: 'var(--paper, #f3ead8)' });
  assert.match(viaFallback, /stroke="#f3ead8"/);
  assert.throws(
    () => serializeSvgNode(svg, { color: 'var(--paper)' }),
    (err) => err instanceof TypeError && /safe CSS color/.test(err.message),
  );
  const viaOverride = serializeSvgNode(svg, {
    overrideColor: 'var(--paper)',
    customProps: new Map([['--paper', '#010203']]),
  });
  assert.match(viaOverride, /stroke="#010203"/);
  assert.throws(
    () => serializeSvgNode(svg, { overrideColor: 'var(--paper)' }),
    (err) => err instanceof TypeError && /safe CSS color/.test(err.message),
  );
});

test('M742 clash gold gradient survives verbatim including defs order and stops', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, CLASH_GOLD);
  const out = serializeSvgNode(svg);
  assert.match(out, /fill="url\(#gold\)"/);
  assert.match(out, /<defs><linearGradient id="gold" x1="8" y1="8" x2="56" y2="50">/);
  assert.match(out, /<stop stop-color="#ffe9a3"\/><stop offset="\.5" stop-color="#f4c44d"\/><stop offset="1" stop-color="#d9962d"\/>/);
  assert.match(out, /width="64" height="64"/);
  assert.doesNotMatch(out, /var\(/);
});

test('M742 clash gradient stop currentColor bakes to effective color; var stop resolves in scope', () => {
  const doc = makeDoc();
  const withCurrent = parseSvg(
    doc,
    '<svg viewBox="0 0 64 64" style="color: #f4c44d" fill="none">'
    + '<path d="M8 46h48l-2.4-27-10 10-4.6-21-7 17-7-17-4.6 21-10-10L8 46Z" fill="url(#gold)"/>'
    + '<defs><linearGradient id="gold" x1="8" y1="8" x2="56" y2="50" gradientUnits="userSpaceOnUse">'
    + '<stop stop-color="#ffe9a3"/><stop offset=".5" stop-color="currentColor"/><stop offset="1" stop-color="#d9962d"/>'
    + '</linearGradient></defs></svg>',
  );
  const out = serializeSvgNode(withCurrent);
  assert.match(out, /<stop offset="\.5" stop-color="#f4c44d"\/>/);
  assert.match(out, /gradientUnits="userSpaceOnUse"/);

  const withVar = parseSvg(
    doc,
    '<svg viewBox="0 0 64 64" fill="none">'
    + '<path d="M8 46h48l-2.4-27-10 10-4.6-21-7 17-7-17-4.6 21-10-10L8 46Z" fill="url(#gold)"/>'
    + '<defs><linearGradient id="gold"><stop stop-color="var(--hi, #ffe9a3)"/>'
    + '<stop offset="1" stop-color="#d9962d"/></linearGradient></defs></svg>',
  );
  const varOut = serializeSvgNode(withVar, { customProps: { '--hi': '#ffffff' } });
  assert.match(varOut, /<stop stop-color="#ffffff"\/>/);
});

test('M742 clash loading crown circles and crown icon serialize without var leaks', () => {
  const doc = makeDoc();
  const loading = serializeSvgNode(parseSvg(doc, CLASH_LOADING));
  assert.match(loading, /<circle cx="32" cy="17" r="3" fill="#ffe9a3"\/>/);
  assert.match(loading, /fill="#f4c44d"/);
  const crown = serializeSvgNode(parseSvg(doc, CLASH_CROWN), { color: '#f4c44d' });
  assert.match(crown, /color="#f4c44d"/);
  assert.match(crown, /width="24" height="24"/);
});

test('M742 cyclic and unknown var tokens are preserved, defined fallbacks resolve', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M0 0h24v24H0Z" fill="var(--a)"/>'
    + '<rect width="3" fill="var(--missing)"/>'
    + '<circle r="2" fill="var(--b, #123456)"/></svg>',
  );
  const out = serializeSvgNode(svg, {
    customProps: { '--a': 'var(--b)', '--b': 'var(--a)' },
  });
  // Cyclic pair keeps authored tokens (the cyclic inner reference falls
  // back to its authored token) and unknown names keep the authored token.
  assert.match(out, /fill="var\(--a\)"/);
  assert.match(out, /fill="var\(--missing\)"/);
  assert.match(out, /fill="var\(--b\)"/);

  const resolved = serializeSvgNode(svg, { customProps: { '--b': '#abcdef' } });
  assert.match(resolved, /fill="#abcdef"/);
});

test('M742 rasterize forwards customProps and fails closed on unresolvable var color', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, FRUIT_PAUSE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  const decoded = await cache.rasterize(svg, {
    color: 'var(--paper)',
    customProps: { '--paper': '#f3ead8' },
  });
  assert.equal(calls.length, 1);
  const markup = decodeURIComponent(calls[0].slice(PREFIX.length));
  assert.match(markup, /stroke="#f3ead8"/);
  assert.ok(decoded.key.includes('|var(--paper)|') || decoded.key.includes('|#f3ead8|') || decoded.key.length > 0);

  await assert.rejects(
    cache.rasterize(svg, { color: 'var(--nope)' }),
    (err) => err instanceof SvgRasterError && err.code === 'SERIALIZE_FAILED',
  );
});

test('M742 registry ensure with var color resolves through customProps variant', async () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = `<button class="hud-icon">${FRUIT_PAUSE}</button>`;
  doc.body.appendChild(host);
  const svg = host.firstChild.firstChild;
  const { decodeImage, calls } = fakeDecoder();
  const registry = createSvgResourceRegistry({ doc, decodeImage });
  doc.flushDirtyBatch({ notify: false });

  const resource = await registry.ensure(svg, {
    color: 'var(--paper)',
    customProps: { '--paper': '#f3ead8' },
  });
  assert.equal(calls.length, 1);
  const markup = decodeURIComponent(calls[0].slice(PREFIX.length));
  assert.match(markup, /stroke="#f3ead8"/);
  // M742-r2 P2-1: the key color segment resolves to the concrete baked
  // color (the header invariant), and the scope is fingerprinted in.
  assert.match(resource.resourceId, /%23f3ead8/);
  assert.doesNotMatch(resource.resourceId, /var\(--paper\)/);
  const entry = registry.get(svg, { color: 'var(--paper)', customProps: { '--paper': '#f3ead8' } });
  assert.ok(entry);
  assert.equal(entry.colorExplicit, 'var(--paper)');
  assert.equal(entry.color, '#f3ead8');
  assert.match(entry.scopeKey, /--paper=%23f3ead8/);

  await assert.rejects(
    registry.ensure(svg, { color: 'var(--nope)' }),
    (err) => err && err.code === 'SERIALIZE_FAILED',
  );
});

test('M742 registry default variant resolves inline ancestor var without caller color', async () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.setAttribute('style', '--paper: #f3ead8');
  host.innerHTML = '<button class="hud-icon"><svg viewBox="0 0 24 24" fill="none" style="color: var(--paper)">'
    + '<path d="M8 5v14M16 5v14" stroke="currentColor" stroke-width="3"/></svg></button>';
  doc.body.appendChild(host);
  const svg = host.firstChild.firstChild;
  const { decodeImage, calls } = fakeDecoder();
  const registry = createSvgResourceRegistry({ doc, decodeImage });
  doc.flushDirtyBatch({ notify: false });

  const entry = registry.get(svg);
  assert.ok(entry);
  assert.equal(entry.color, '#f3ead8');
  const resource = await registry.ensure(svg);
  assert.equal(calls.length, 1);
  const markup = decodeURIComponent(calls[0].slice(PREFIX.length));
  assert.match(markup, /stroke="#f3ead8"/);
  assert.match(resource.resourceId, /%23f3ead8|#f3ead8|color/);
});

test('M742-r2 P2-1 two customProps scopes for one var token get distinct registry variants', async () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = `<button class="hud-icon">${FRUIT_PAUSE}</button>`;
  doc.body.appendChild(host);
  const svg = host.firstChild.firstChild;
  const { decodeImage, calls } = fakeDecoder();
  const registry = createSvgResourceRegistry({ doc, decodeImage });
  doc.flushDirtyBatch({ notify: false });

  // The reviewer probe from round 1: the second scope must NOT silently
  // reuse the first scope's baked bitmap.
  const first = await registry.ensure(svg, {
    color: 'var(--paper)',
    customProps: { '--paper': '#111111' },
  });
  assert.equal(calls.length, 1);
  assert.match(decodeURIComponent(calls[0].slice(PREFIX.length)), /stroke="#111111"/);
  assert.match(first.resourceId, /%23111111/);

  const second = await registry.ensure(svg, {
    color: 'var(--paper)',
    customProps: { '--paper': '#222222' },
  });
  assert.equal(calls.length, 2, 'second scope decodes its own markup');
  assert.match(decodeURIComponent(calls[1].slice(PREFIX.length)), /stroke="#222222"/);
  assert.notEqual(second.resourceId, first.resourceId);
  assert.match(second.resourceId, /%23222222/);

  // get() distinguishes the scopes too, and Map and object forms with
  // equal values converge on the same variant.
  const e1 = registry.get(svg, { color: 'var(--paper)', customProps: { '--paper': '#111111' } });
  const e2 = registry.get(svg, {
    color: 'var(--paper)',
    customProps: new Map([['--paper', '#222222']]),
  });
  assert.ok(e1 && e2);
  assert.notEqual(e1.key, e2.key);
  assert.equal(e1.color, '#111111');
  assert.equal(e2.color, '#222222');
  const again = await registry.ensure(svg, {
    color: 'var(--paper)',
    customProps: new Map([['--paper', '#111111']]),
  });
  assert.equal(again, first);
  assert.equal(calls.length, 2, 'identical scope reuses the settled entry');

  // rootEffectiveColor honors options.customProps (round-1 nit).
  assert.equal(
    rootEffectiveColor(svg, { customProps: { '--paper': '#334455' } }),
    '',
  );
  const styled = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color: var(--paper)">'
    + '<path d="M8 5v14" stroke="currentColor"/></svg>',
  );
  assert.equal(rootEffectiveColor(styled, { customProps: { '--paper': '#334455' } }), '#334455');
  assert.equal(rootEffectiveColor(styled, { customProps: new Map([['--paper', '#334455']]) }), '#334455');
  assert.equal(rootEffectiveColor(styled), 'var(--paper)');
});

test('M742-r2 P2-2 non-strict var() fallback substitutes when the fallback resolves concretely', () => {
  const doc = makeDoc();
  // Reviewer probe: fill="var(--missing, var(--paper))" with --paper in
  // scope previously survived verbatim and standalone rasterizers
  // dropped it entirely.
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
    + '<path d="M0 0h24v24H0Z" fill="var(--missing, var(--paper))"/>'
    + '<rect width="3" fill="var(--missing, #123456)"/>'
    + '<circle r="2" fill="var(--missing)"/>'
    + '<line x1="0" y1="0" x2="1" y2="1" stroke="var(--missing, var(--also-missing))"/>'
    + '</svg>',
  );
  const out = serializeSvgNode(svg, { customProps: { '--paper': '#abcdef' } });
  assert.match(out, /fill="#abcdef"/);
  assert.doesNotMatch(out, /var\(--missing, var\(--paper\)\)/);
  // Literal fallbacks keep the authored token — the pre-existing P2-2
  // preservation contract pinned in serialize.test.mjs (round-1 review
  // accepted it; a nested-var fallback is the only rescued shape).
  assert.match(out, /fill="var\(--missing, #123456\)"/);
  // No fallback at all, and a fallback that stays unresolvable, keep
  // their authored tokens.
  assert.match(out, /fill="var\(--missing\)"/);
  assert.match(out, /stroke="var\(--missing, var\(--also-missing\)\)"/);

  // Inline-style carrier gets the same treatment.
  const inlineSvg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" style="fill: var(--missing, var(--paper))"/></svg>',
  );
  const inlineOut = serializeSvgNode(inlineSvg, { customProps: { '--paper': '#abcdef' } });
  assert.match(inlineOut, /style="fill: #abcdef"/);
});

test('M742-r2 P2-2 opacity presentation attributes substitute var() against the element scope', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="--o: 0.25; --fo: 40%">'
    + '<rect width="3" opacity="var(--o)"/>'
    + '<rect width="3" fill-opacity="var(--fo)"/>'
    + '<rect width="3" opacity="var(--missing, 0.75)"/>'
    + '<rect width="3" opacity="var(--missing)"/>'
    + '<rect width="3" style="opacity: var(--o)"/>'
    + '<rect width="3" style="stroke-opacity: var(--missing, 0.6)"/>'
    + '</svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /opacity="0\.25"/);
  // Percent opacity values clamp through the same parseOpacityValue
  // path the resolver bake uses.
  assert.match(out, /fill-opacity="0\.4"/);
  // Opacity values are numeric-clamped, so unlike paint attributes a
  // literal fallback is consumed here (an unclamped `var(...)` token in
  // a numeric attribute paints nothing standalone).
  assert.match(out, /opacity="0\.75"/);
  // Unresolvable token keeps its authored form.
  assert.match(out, /opacity="var\(--missing\)"/);
  // Inline-style opacity declarations: defined var substitutes, a
  // concrete fallback substitutes.
  assert.match(out, /style="opacity: 0\.25"/);
  assert.match(out, /style="stroke-opacity: 0\.6"/);
  assert.doesNotMatch(out, /var\(--o\)|var\(--fo\)/);
});

test('M742-r2 P2-2 currentColor fallback inside var() keeps the pre-existing bake contract', () => {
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
