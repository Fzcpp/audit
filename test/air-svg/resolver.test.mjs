import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { StyleResolver } from '../../src/air-style/index.mjs';
import { serializeSvgNode } from '../../src/air-svg/serialize.mjs';
import { parseSvg, makeDoc } from './helpers.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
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

test('real StyleResolver bakes computed color and opacity into every element', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color: rgb(255, 0, 0)"><path d="M0 0" stroke="currentColor"/></svg>',
  );
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: 'path', declarations: { opacity: '0.25' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<svg[^>]*color="rgb\(255, 0, 0\)"[^>]*width="24"/);
  assert.match(out, /<path d="M0 0" stroke="rgb\(255, 0, 0\)" color="rgb\(255, 0, 0\)" opacity="0\.25"\/>/);
});

test('real StyleResolver bakes computed color and keeps authored opacity over default', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color: #010203"><path d="M0 0" style="fill: currentColor; opacity: 0.9"/></svg>',
  );
  const resolver = new StyleResolver();
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<path d="M0 0" color="rgb\(1, 2, 3\)" opacity="0\.9" style="fill: rgb\(1, 2, 3\)"\/>/);
});

test('cascade rules by class reach the standalone svg via resolveStyle', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g class="hot"><path d="M0 0" fill="currentColor"/></g></svg>',
  );
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.hot', declarations: { color: '#ff8800' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<g class="hot" color="rgb\(255, 136, 0\)">/);
  assert.match(out, /<path d="M0 0" fill="rgb\(255, 136, 0\)" color="rgb\(255, 136, 0\)"\/>/);
});


test('real StyleResolver class fill/stroke rules reach standalone SVG and override authored paints (P1-4)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path class="icon" d="M0 0" fill="red"/></svg>');
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.icon',
    declarations: { fill: '#00ff00', stroke: '#0000ff', 'fill-opacity': '50%', 'stroke-width': '2px' },
  }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(
    out,
    /<path class="icon" d="M0 0" fill="#00ff00" stroke="#0000ff" color="rgb\(0, 0, 0\)" fill-opacity="0\.5" stroke-width="2px"\/>/,
  );
});

test('real StyleResolver group class fill/stroke emits inherited presentation attributes (P1-4)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><g class="hot"><path d="M0 0"/></g></svg>');
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.hot', declarations: { fill: '#ff8800', stroke: '#123456' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<g class="hot" fill="#ff8800" stroke="#123456" color="rgb\(0, 0, 0\)">/);
  assert.match(out, /<path d="M0 0" color="rgb\(0, 0, 0\)"\/>/);
});

test('real StyleResolver rules with unsafe paint URLs are dropped (P1-4)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path class="icon" d="M0 0" fill="red"/></svg>');
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.icon',
    declarations: { fill: 'url(https://evil.example/p.svg#g)', stroke: 'url(#ok)' },
  }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.doesNotMatch(out, /evil\.example/);
  assert.match(out, /fill="red" stroke="url\(#ok\)"/);
});

test('real StyleResolver opacity 1 !important overrides stale inline opacity (P1-4)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" style="opacity: 0.9"/></svg>');
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: 'path', declarations: { opacity: '1 !important' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<path d="M0 0" color="rgb\(0, 0, 0\)" opacity="1"\/>/);
  assert.doesNotMatch(out, /opacity: 0\.9/);
});

test('real StyleResolver default opacity does not clobber an authored opacity attribute (P1-4)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" opacity="0.5"/></svg>');
  const resolver = new StyleResolver();
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<path d="M0 0" opacity="0\.5" color="rgb\(0, 0, 0\)"\/>/);
  assert.doesNotMatch(out, /opacity="1"/);
});

test('real StyleResolver rule opacity overrides an authored presentation attribute (P1-4)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" opacity="0.5"/></svg>');
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: 'path', declarations: { opacity: '1' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<path d="M0 0" opacity="1" color="rgb\(0, 0, 0\)"\/>/);
});


test('computed fill matching inline style still replaces a stale conflicting attribute (P1-4)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path class="icon" d="M0 0" fill="red" style="fill: #00ff00"/></svg>',
  );
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.icon', declarations: { fill: '#00ff00' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.doesNotMatch(out, /fill="red"|fill: #00ff00/);
  assert.match(out, /fill="#00ff00"/);
});

test('P1-3: StyleResolver opacity initial !important overrides stale inline and attribute opacity', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" style="opacity: 0.9" opacity="0.8"/></svg>');
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: 'path', declarations: { opacity: 'initial !important' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<path d="M0 0" opacity="1"/);
  assert.doesNotMatch(out, /opacity: 0\.9|opacity="0\.8"/);
});

test('P1-3: StyleResolver opacity inherit/unset !important overrides stale opacity when parent has no value', () => {
  const doc = makeDoc();
  for (const keyword of ['inherit', 'unset']) {
    const svg = parseSvg(
      doc,
      '<svg viewBox="0 0 24 24"><g><path class="op" d="M0 0" style="opacity: 0.9" opacity="0.8"/></g></svg>',
    );
    const resolver = new StyleResolver();
    resolver.setRules([{ selector: '.op', declarations: { opacity: `${keyword} !important` } }]);
    const out = serializeSvgNode(svg, { resolveStyle: resolver });
    assert.match(out, /<path class="op" d="M0 0" opacity="1"/, keyword);
    assert.doesNotMatch(out, /opacity: 0\.9|opacity="0\.8"/, keyword);
  }
});

test('P1-3: StyleResolver opacity inherit copies an explicit parent rule value', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g class="parent"><path class="op" d="M0 0" opacity="0.8"/></g></svg>',
  );
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.parent', declarations: { opacity: '0.4' } },
    { selector: '.op', declarations: { opacity: 'inherit !important' } },
  ]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<g class="parent"[^>]*opacity="0\.4"/);
  assert.match(out, /<path class="op" d="M0 0"[^>]*opacity="0\.4"/);
  assert.doesNotMatch(out, /opacity="0\.8"|opacity="1"/);
});

test('P1-3: bare StyleRecord callbacks preserve authored opacity like the resolver object form', () => {
  const doc = makeDoc();
  const resolver = new StyleResolver();
  const svgA = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" opacity="0.4"/></svg>');
  const svgB = parseSvg(doc, '<svg viewBox="0 0 24 24"><g opacity="0.3"><circle r="2"/></g></svg>');
  const fnA = serializeSvgNode(svgA, { resolveStyle: (n) => resolver.resolveNode(n) });
  const objA = serializeSvgNode(svgA, { resolveStyle: resolver });
  assert.equal(fnA, objA);
  assert.match(fnA, /opacity="0\.4"/);
  assert.doesNotMatch(fnA, /opacity="1"/);
  const fnB = serializeSvgNode(svgB, { resolveStyle: (n) => resolver.resolveNode(n) });
  const objB = serializeSvgNode(svgB, { resolveStyle: resolver });
  assert.equal(fnB, objB);
  assert.match(fnB, /<g opacity="0\.3"/);
  assert.doesNotMatch(fnB, /opacity="1"/);
});

test('P1-3: bare StyleRecord bakes non-default computed opacity and explicit plain objects apply opacity 1', () => {
  const doc = makeDoc();
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: 'path', declarations: { opacity: '0.5' } }]);
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" opacity="0.9"/></svg>');
  const fnOut = serializeSvgNode(svg, { resolveStyle: (n) => resolver.resolveNode(n) });
  assert.match(fnOut, /opacity="0\.5"/);
  assert.doesNotMatch(fnOut, /opacity="0\.9"/);
  const plain = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" style="opacity: 0.9"/></svg>');
  const plainOut = serializeSvgNode(plain, { resolveStyle: () => ({ opacity: 1 }) });
  assert.match(plainOut, /opacity="1"/);
  assert.doesNotMatch(plainOut, /opacity: 0\.9/);
});

test('P1-3: bare StyleRecord lacks cascade provenance for an explicit opacity:1 reset (documented)', () => {
  const doc = makeDoc();
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: 'path', declarations: { opacity: '1 !important' } }]);
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" style="opacity: 0.9"/></svg>');
  const viaObject = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(viaObject, /opacity="1"/);
  assert.doesNotMatch(viaObject, /opacity: 0\.9/);
  // A bare StyleRecord only carries numeric values; callers needing an explicit
  // opacity:1/initial/inherit reset pass the resolver object (or a plain object
  // with an explicit opacity entry).
  const viaRecord = serializeSvgNode(svg, { resolveStyle: (n) => resolver.resolveNode(n) });
  assert.match(viaRecord, /opacity: 0\.9/);
});

test('P2-1: StyleResolver initial/unset resets override stale presentation attributes', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path class="t" d="M0 0" fill="red" stroke="red" opacity="0.5" '
    + 'fill-opacity="0.3" stroke-opacity="0.4" stroke-width="5"/></svg>',
  );
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.t',
    declarations: {
      fill: 'initial',
      stroke: 'initial',
      opacity: 'initial',
      'fill-opacity': 'initial',
      'stroke-opacity': 'unset',
      'stroke-width': 'initial',
    },
  }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /fill="#000000"/);
  assert.match(out, /stroke="none"/);
  assert.match(out, /opacity="1"/);
  assert.match(out, /fill-opacity="1"/);
  assert.match(out, /stroke-opacity="1"/);
  assert.match(out, /stroke-width="1px"/);
  assert.doesNotMatch(
    out,
    /fill="red"|stroke="red"|opacity="0\.5"|fill-opacity="0\.3"|stroke-opacity="0\.4"|stroke-width="5"/,
  );
});

test('P2-1: StyleResolver unset/initial/inherit without parent value resets stale fill', () => {
  const doc = makeDoc();
  for (const keyword of ['unset', 'initial', 'inherit']) {
    const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><g><path class="u" d="M0 0" fill="red"/></g></svg>');
    const resolver = new StyleResolver();
    resolver.setRules([{ selector: '.u', declarations: { fill: `${keyword} !important` } }]);
    const out = serializeSvgNode(svg, { resolveStyle: resolver });
    assert.match(out, /fill="#000000"/, keyword);
    assert.doesNotMatch(out, /fill="red"/, keyword);
  }
});

test('P1-3/P2-1: inherit resets follow ancestor presentation attributes when resolver has no cascaded value', () => {
  const doc = makeDoc();
  const opacitySvg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g opacity="0.3"><path class="op" d="M0 0" style="opacity: 0.9" opacity="0.8"/></g></svg>',
  );
  const opacityResolver = new StyleResolver();
  opacityResolver.setRules([{ selector: '.op', declarations: { opacity: 'inherit !important' } }]);
  const opacityOut = serializeSvgNode(opacitySvg, { resolveStyle: opacityResolver });
  assert.match(opacityOut, /<g opacity="0\.3"/);
  assert.match(opacityOut, /<path class="op" d="M0 0"[^>]*opacity="0\.3"/);
  assert.doesNotMatch(opacityOut, /opacity="1"|opacity: 0\.9|opacity="0\.8"/);

  const fillSvg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g fill="#00aa00"><path class="f" d="M0 0" fill="red"/></g></svg>',
  );
  const fillResolver = new StyleResolver();
  fillResolver.setRules([{ selector: '.f', declarations: { fill: 'inherit !important' } }]);
  const fillOut = serializeSvgNode(fillSvg, { resolveStyle: fillResolver });
  assert.match(fillOut, /fill="#00aa00"/);
  assert.doesNotMatch(fillOut, /fill="red"/);
});

test('P2-1: reset detection mirrors media matching and inline !important priority', () => {
  const doc = makeDoc();
  const offSvg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path class="m" d="M0 0" fill="red"/></svg>');
  const offResolver = new StyleResolver();
  offResolver.setRules([{
    selector: '.m',
    media: '(min-width: 100px)',
    declarations: { fill: 'initial' },
  }]);
  const offOut = serializeSvgNode(offSvg, { resolveStyle: offResolver });
  assert.match(offOut, /fill="red"/);
  assert.doesNotMatch(offOut, /fill="#000000"/);

  const inlineSvg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path class="p" d="M0 0" fill="red" style="fill: blue !important"/></svg>',
  );
  const inlineResolver = new StyleResolver();
  inlineResolver.setRules([{ selector: '.p', declarations: { fill: 'initial !important' } }]);
  const inlineOut = serializeSvgNode(inlineSvg, { resolveStyle: inlineResolver });
  assert.match(inlineOut, /fill="blue"/);
  assert.doesNotMatch(inlineOut, /fill="#000000"|fill="red"/);
});
