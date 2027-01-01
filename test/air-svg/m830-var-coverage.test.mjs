// M830 follow-ups to M742 (var() paints for inline icons / gradient
// stops) and M786 (registry variant split).
//
// Probes against the M742/M786 tip found four concrete residuals where a
// resolvable `var()` token still reached standalone markup (dropping
// the paint/length in a standalone rasterizer) or the registry served
// a stale default:
//
//  1. Resolver-supplied opacity with a literal fallback
//     (`opacity: var(--o, 0.7)` via resolveStyle) was DROPPED entirely:
//     the overrides loop parsed it with the non-strict resolver, while
//     the authored-attribute/inline paths (M742-r2) already consumed
//     literal fallbacks strictly.
//  2. Non-paint numeric/length presentation props (`stroke-width`,
//     `stroke-dasharray`, `font-size`, …) kept `var(--x)` tokens in
//     every carrier (authored attribute, inline style, resolver
//     override) even when the name was defined in scope or a literal
//     fallback existed — standalone presentation attributes cannot
//     resolve var().
//  3. `<style>` rule declarations kept `var(--x)` when the scope came
//     only from `options.customProps` (never emitted into the output),
//     leaving the rule dangling with no definition anywhere.
//  4. A silent ancestor inline-var change (no dirty batch) was
//     invisible to registry.refresh(): the subtree signature cannot see
//     above the svg root, so refresh reported "unchanged", get() kept
//     serving the old-color default entry, and ensure() minted a
//     second variant beside it.
//
// Paint props (fill/stroke/stop-color…) keep the M742-r2 P2-2
// authored-token contract (literal fallbacks preserved; only defined
// names / nested-var fallbacks substitute) — pinned below.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSvgResourceRegistry } from '../../src/air-svg/registry.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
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

test('M830 resolver opacity consumes literal var fallback (was dropped)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><rect width="3" fill="red"/></svg>');
  const out = serializeSvgNode(svg, {
    resolveStyle: () => ({ opacity: 'var(--o, 0.7)' }),
  });
  assert.match(out, /opacity="0\.7"/);
  const filled = serializeSvgNode(svg, {
    resolveStyle: () => ({ 'fill-opacity': 'var(--fo, 40%)' }),
  });
  assert.match(filled, /fill-opacity="0\.4"/);
  // Defined name still substitutes (control), unresolvable keeps the
  // pre-existing drop for resolver opacity (no authored value to keep).
  const defined = serializeSvgNode(svg, {
    resolveStyle: () => ({ '--o': '0.25', opacity: 'var(--o)' }),
  });
  assert.match(defined, /opacity="0\.25"/);
});

test('M830 numeric presentation attrs substitute var strictly (defined + fallback)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="--w: 3; --d: 4 2; --fs: 14px">'
    + '<path d="M0 0H1" stroke="#000" stroke-width="var(--w)" stroke-dasharray="var(--d)"/>'
    + '<path d="M0 0H1" stroke="#000" stroke-width="var(--missing, 2)"/>'
    + '<path d="M0 0H1" stroke="#000" stroke-width="var(--missing)"/>'
    + '<text font-size="var(--fs)" fill="#000">hi</text></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /stroke-width="3"/);
  assert.match(out, /stroke-dasharray="4 2"/);
  assert.match(out, /stroke-width="2"/);
  // Unresolvable token keeps its authored form (P2-2 spirit).
  assert.match(out, /stroke-width="var\(--missing\)"/);
  assert.match(out, /font-size="14px"/);
  assert.doesNotMatch(out, /var\(--w\)|var\(--d\)|var\(--fs\)/);
});

test('M830 inline-style numeric decls substitute var strictly incl. customProps-only scope', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M0 0H1" stroke="#000" style="stroke-width: var(--w)"/>'
    + '<text style="font-size: var(--fs, 12px)" fill="#000">hi</text>'
    + '<path d="M0 0H1" stroke="#000" style="stroke-dashoffset: var(--missing)"/></svg>',
  );
  const out = serializeSvgNode(svg, { customProps: { '--w': '5' } });
  assert.match(out, /style="stroke-width: 5"/);
  assert.match(out, /style="font-size: 12px"/);
  // Unresolvable token keeps the authored declaration.
  assert.match(out, /style="stroke-dashoffset: var\(--missing\)"/);
  assert.doesNotMatch(out, /var\(--w\)|var\(--fs/);
});

test('M830 resolver numeric props substitute literal fallbacks; paint props keep P2-2 contract', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M0 0H1" stroke="#000"/>'
    + '<defs><linearGradient id="g"><stop/></linearGradient></defs></svg>',
  );
  const out = serializeSvgNode(svg, {
    resolveStyle: () => ({
      'stroke-width': 'var(--w, 2)',
      'font-size': 'var(--fs, 14px)',
      fill: 'var(--c, #123456)',
      'stop-color': 'var(--sc, #abcdef)',
    }),
  });
  assert.match(out, /stroke-width="2"/);
  assert.match(out, /font-size="14px"/);
  // Paint carriers keep the authored token with its literal fallback
  // (M742-r2 P2-2), exactly as before this mission.
  assert.match(out, /fill="var\(--c, #123456\)"/);
  assert.match(out, /stop-color="var\(--sc, #abcdef\)"/);
});

test('M830 strict substitution fails closed on unsafe resolved values', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M0 0H1" stroke="#000" stroke-width="var(--w)"/></svg>',
  );
  // A scope value carrying a ;{} payload must not reach an attribute:
  // the substitution sanitizes to null and the attribute drops.
  const out = serializeSvgNode(svg, {
    customProps: { '--w': '3;fill: url(https://ext.example/x)' },
  });
  assert.doesNotMatch(out, /stroke-width=/);
  assert.doesNotMatch(out, /ext\.example/);
});

test('M830 <style> rule var() substitutes when defined via customProps only', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.a{fill: var(--ink); stroke-width: var(--w)}</style>'
    + '<path class="a" d="M0 0H1"/></svg>',
  );
  const out = serializeSvgNode(svg, {
    customProps: { '--ink': '#00ff00', '--w': '3' },
  });
  assert.match(out, /\.a\{fill: #00ff00 ?; ?stroke-width: 3/);
  assert.doesNotMatch(out, /var\(--ink\)|var\(--w\)/);
  // Gradient-stop rules get the same treatment (the clash shape).
  const grad = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.s{stop-color: var(--hi)}</style>'
    + '<defs><linearGradient id="g"><stop class="s"/></linearGradient></defs></svg>',
  );
  const gradOut = serializeSvgNode(grad, { customProps: { '--hi': '#ffffff' } });
  assert.match(gradOut, /\.s\{stop-color: #ffffff/);
});

test('M830 <style> rule var() keeps literal fallbacks and unresolvable tokens authored', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.a{fill: var(--ink, #ff0000); stroke: var(--missing);'
    + ' fill-opacity: var(--missing, var(--ink))}</style><path class="a" d="M0 0H1"/></svg>',
  );
  const out = serializeSvgNode(svg, { customProps: { '--ink': '#00ff00' } });
  // Defined name substitutes (the primary name wins; the literal
  // fallback is only consulted when the name is undefined, below).
  assert.match(out, /\.a\{fill: #00ff00/);
  assert.match(out, /stroke: var\(--missing\)/);
  // Nested-var fallback that resolves concretely substitutes (M742-r2).
  assert.match(out, /fill-opacity: #00ff00/);
  // Undefined name with a literal fallback keeps the authored token:
  // standalone CSS resolves the fallback itself (and this preserves the
  // M674 paint-fallback pinned shape where a var() fallback survives
  // the <style> rewrite).
  const undef = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.a{fill: var(--ink, #ff0000)}</style><path class="a" d="M0 0H1"/></svg>',
  );
  assert.match(serializeSvgNode(undef), /\.a\{fill: var\(--ink, #ff0000\)\}/);
});

test('M830 <style> rule var substitution is sanitizer-gated and scope-local', () => {
  const doc = makeDoc();
  // Unsafe scope value: substitution would smuggle a URL into a paint
  // declaration — the sanitizer rejects it and the authored token stays.
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.a{fill: var(--ink)}</style><path class="a" d="M0 0H1"/></svg>',
  );
  const out = serializeSvgNode(svg, {
    customProps: { '--ink': 'url(https://ext.example/x.svg)' },
  });
  assert.match(out, /\.a\{fill: var\(--ink\)\}/);
  assert.doesNotMatch(out, /ext\.example/);
  // A --var declaration inside the <style> text itself is not harvested
  // as scope (only declarations/inline/customProps are): still authored.
  const scoped = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.a{--ink: #00ff00; fill: var(--ink)}</style>'
    + '<path class="a" d="M0 0H1"/></svg>',
  );
  const scopedOut = serializeSvgNode(scoped);
  assert.match(scopedOut, /fill: var\(--ink\)/);
});

test('M830 registry refresh detects silent ancestor var change and re-keys the default', async () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.setAttribute('style', '--paper: #111111');
  host.innerHTML = '<svg viewBox="0 0 24 24" style="color: var(--paper)">'
    + '<path d="M0 0H1" stroke="currentColor"/></svg>';
  doc.body.appendChild(host);
  const svg = host.firstChild;
  const PREFIX = 'data:image/svg+xml;charset=utf-8,';
  const { decodeImage, calls } = fakeDecoder();
  const registry = createSvgResourceRegistry({ doc, decodeImage });
  doc.flushDirtyBatch({ notify: false });

  const first = await registry.ensure(svg);
  assert.match(first.resourceId, /%23111111/);
  assert.equal(registry.entries.size, 1);

  // Silent ancestor mutation (no dirty batch notified): refresh must
  // notice via the boot-scope fingerprint — previously "unchanged",
  // get() kept serving the #111111 default while ensure() minted a twin.
  host.setAttribute('style', '--paper: #222222');
  const summary = registry.refresh(doc);
  assert.equal(summary.changed, 1, 'ancestor scope change invalidates the default');
  assert.equal(registry.entries.size, 1, 'old-color entry replaced, no accumulation');
  const next = registry.get(svg);
  assert.ok(next, 'bare get resolves the re-registered default');
  assert.equal(next.color, '#222222');
  assert.match(next.key, /%23222222/);
  assert.match(next.key, /\|v2$/);

  const second = await registry.ensure(svg);
  assert.equal(second.resourceId, next.key);
  const markup = decodeURIComponent(calls[calls.length - 1].slice(PREFIX.length));
  assert.match(markup, /stroke="#222222"/);
  assert.equal(registry.get(svg).key, next.key, 'get() and ensure() agree after refresh');
  registry.dispose();
});

test('M830 registry refresh stays quiet when the ancestor scope is unchanged', async () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.setAttribute('style', '--paper: #111111');
  host.innerHTML = '<svg viewBox="0 0 24 24" style="color: var(--paper)">'
    + '<path d="M0 0H1" stroke="currentColor"/></svg>';
  doc.body.appendChild(host);
  const { decodeImage } = fakeDecoder();
  const registry = createSvgResourceRegistry({ doc, decodeImage });
  doc.flushDirtyBatch({ notify: false });
  const before = registry.get(host.firstChild);
  const summary = registry.refresh(doc);
  assert.equal(summary.changed, 0);
  assert.equal(summary.unchanged, 1);
  assert.equal(registry.get(host.firstChild), before, 'same entry object, no spurious invalidation');
  registry.dispose();
});
