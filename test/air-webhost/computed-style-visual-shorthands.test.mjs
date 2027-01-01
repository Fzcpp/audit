// M1508: computed-style visual paint shorthand serialization fidelity.
// Regression target: `getComputedStyle(el).boxShadow` returned "none" for
// `box-shadow: 0 0 18px 4px rgba(...)` even though the resolver produced
// shadow layers (brick-breaker panel probe false negative). All tests use
// the real Rust style kernel + VirtualDocument host (no mock resolver), pure
// Node: the host owns one lazy kernel session fed from APR1 bytes built from
// the test stylesheet, so inline style edits re-resolve live.
//
// The inline/value kernel core adapters are bound before the suite runs
// (kernel-only CSSOM: `element.style` writes require the inline core adapter,
// and value parsing requires the value core adapter). Border/outline assertions
// follow the documented StyleRecord v2 contract: the row carries ONE border
// style word and ONE border color word shared by all four sides (per-side
// style/color declarations are not representable), and outline carries the
// style code plus a width-present flag (exact outline width/color are not in
// the v2 contract; outline-offset is carried and resolved).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { encodeKernelRules } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';

const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const coreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_PATH))),
  {},
).exports;
const inlineCoreAdapter = createInlineCoreAdapter({ exports: coreExports, memory: coreExports.memory });
const valueCoreAdapter = createValueCoreAdapter({ exports: coreExports, memory: coreExports.memory });
let priorInlineProvider = null;
let priorValueProvider = null;

before(() => {
  priorInlineProvider = getInlineCoreAdapterProvider();
  priorValueProvider = getValueCoreAdapterProvider();
  setInlineCoreAdapterProvider(inlineCoreAdapter);
  setValueCoreAdapterProvider(valueCoreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
  setValueCoreAdapterProvider(priorValueProvider);
});

const VIEWPORT = { width: 800, height: 600, dpr: 1 };

function makeHost(cssTexts, bodyHtml) {
  const texts = Array.isArray(cssTexts) ? cssTexts : [cssTexts];
  const doc = buildDocumentFromHtml(
    `<html><head><style>${texts.join('\n')}</style></head><body>${bodyHtml}</body></html>`,
  );
  const compiled = compileCssTextsToRules(texts);
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    precompiledRules: encodeKernelRules(compiled.rules),
    styleKernelBinding: { exports: coreExports, memory: coreExports.memory },
  });
  return { doc, host };
}

function kernelFacade(host) {
  const resolver = host.computedStyleService.getResolver();
  assert.ok(resolver && resolver.kernelFacade, 'host-owned kernel resolver is active');
  return resolver.kernelFacade;
}

function noObjectLeak(value) {
  assert.equal(typeof value, 'string', `expected string, got ${typeof value}`);
  assert.ok(!value.includes('[object Object]'), `leaked object stringification: ${value}`);
  assert.ok(!value.includes('undefined'), `leaked undefined: ${value}`);
  assert.ok(!value.includes('NaN'), `leaked NaN: ${value}`);
}

test('M1508: box-shadow single layer with spread/blur/rgba serializes (probe regression)', () => {
  const { doc, host } = makeHost(
    '.panel { box-shadow: 0 0 18px 4px rgba(255, 0, 0, 0.5); }',
    '<div id="x" class="panel"></div>',
  );
  try {
    const s = host.window.getComputedStyle(doc.getElementById('x'));
    noObjectLeak(s.boxShadow);
    assert.equal(s.boxShadow, '0px 0px 18px 4px rgba(255, 0, 0, 0.5)');
    assert.equal(s.getPropertyValue('box-shadow'), s.boxShadow);
    assert.equal(s.getPropertyValue('boxShadow'), s.boxShadow);
  } finally { host.dispose(); }
});

test('M1508: box-shadow multi-layer keeps inset keyword first and never truncates', () => {
  const { doc, host } = makeHost(
    '.a { box-shadow: 0 0 18px 4px rgba(255,0,0,0.5), inset 2px 3px 4px 1px rgb(0,0,255), 5px 6px red; }',
    '<div id="x" class="a"></div>',
  );
  try {
    const s = host.window.getComputedStyle(doc.getElementById('x'));
    noObjectLeak(s.boxShadow);
    assert.equal(
      s.boxShadow,
      '0px 0px 18px 4px rgba(255, 0, 0, 0.5), inset 2px 3px 4px 1px rgb(0, 0, 255), 5px 6px rgb(255, 0, 0)',
    );
    assert.ok(s.boxShadow.includes('inset 2px 3px 4px 1px rgb(0, 0, 255)'), 'inset layer preserved');
    assert.ok(!s.boxShadow.includes('rgb(255, 255, 255)'), 'no invented layer');
  } finally { host.dispose(); }
});

test('M1508: box-shadow omits zero blur/spread, keeps color keyword resolved, none only when empty', () => {
  const { doc, host } = makeHost(
    '.a { box-shadow: 1px 2px red; } .b { box-shadow: none; } .c { box-shadow: 0 0; } .d { }',
    '<div id="a" class="a"></div><div id="b" class="b"></div><div id="c" class="c"></div><div id="d" class="d"></div>',
  );
  try {
    const win = host.window;
    assert.equal(win.getComputedStyle(doc.getElementById('a')).boxShadow, '1px 2px rgb(255, 0, 0)');
    assert.equal(win.getComputedStyle(doc.getElementById('b')).boxShadow, 'none');
    assert.equal(win.getComputedStyle(doc.getElementById('c')).boxShadow, '0px 0px rgb(0, 0, 0)');
    assert.equal(win.getComputedStyle(doc.getElementById('d')).boxShadow, 'none');
    assert.equal(win.getComputedStyle(doc.getElementById('d')).textShadow, 'none');
  } finally { host.dispose(); }
});

test('M1508: text-shadow multi-layer serializes without spread/inset and inherits', () => {
  const { doc, host } = makeHost(
    '.p { text-shadow: 1px 2px 3px red, 0 0 5px rgba(0,255,0,0.8); }',
    '<div class="p" id="p"><span id="x"></span></div>',
  );
  try {
    const expected = '1px 2px 3px rgb(255, 0, 0), 0px 0px 5px rgba(0, 255, 0, 0.8)';
    const s = host.window.getComputedStyle(doc.getElementById('x'));
    noObjectLeak(s.textShadow);
    assert.equal(s.textShadow, expected, 'text-shadow inherits from parent');
    assert.equal(s.getPropertyValue('text-shadow'), expected);
    assert.equal(host.window.getComputedStyle(doc.getElementById('p')).textShadow, expected);
  } finally { host.dispose(); }
});

test('M1508: em/rem/currentColor shadow lengths resolve through the live kernel', () => {
  const { doc, host } = makeHost(
    '.a { font-size: 20px; color: rgb(9,8,7); box-shadow: 1em 0.5rem 2px currentColor; }',
    '<div id="x" class="a"></div>',
  );
  try {
    const s = host.window.getComputedStyle(doc.getElementById('x'));
    noObjectLeak(s.boxShadow);
    assert.equal(s.boxShadow, '16px 8px 2px rgb(9, 8, 7)');
  } finally { host.dispose(); }
});

test('M1508: filter chain and backdrop-filter serialize as function lists, none when empty', () => {
  const { doc, host } = makeHost(
    '.a { filter: blur(4px) brightness(1.2); backdrop-filter: blur(2px) saturate(150%); }'
    + '.b { filter: none; backdrop-filter: none; } .c { }',
    '<div id="a" class="a"></div><div id="b" class="b"></div><div id="c" class="c"></div>',
  );
  try {
    const win = host.window;
    const a = win.getComputedStyle(doc.getElementById('a'));
    noObjectLeak(a.filter);
    noObjectLeak(a.backdropFilter);
    assert.equal(a.filter, 'blur(4px) brightness(1.2)');
    assert.equal(a.backdropFilter, 'blur(2px) saturate(1.5)');
    assert.equal(a.getPropertyValue('backdrop-filter'), a.backdropFilter);
    assert.equal(a.getPropertyValue('backdropFilter'), a.backdropFilter);
    const b = win.getComputedStyle(doc.getElementById('b'));
    assert.equal(b.filter, 'none');
    assert.equal(b.backdropFilter, 'none');
    const c = win.getComputedStyle(doc.getElementById('c'));
    assert.equal(c.filter, 'none');
    assert.equal(c.backdropFilter, 'none');
    assert.equal(c.clipPath, 'none');
  } finally { host.dispose(); }
});

test('M1508: filter functions normalize em lengths, percent args, angles and drop-shadow', () => {
  const { doc, host } = makeHost(
    '.a { font-size: 20px; filter: blur(0.5em) brightness(120%) hue-rotate(90deg) drop-shadow(1px 2px 3px red) opacity(50%) grayscale(1); }',
    '<div id="x" class="a"></div>',
  );
  try {
    const s = host.window.getComputedStyle(doc.getElementById('x'));
    noObjectLeak(s.filter);
    assert.equal(
      s.filter,
      'blur(10px) brightness(1.2) hue-rotate(90deg) drop-shadow(1px 2px 3px rgb(255, 0, 0)) opacity(0.5) grayscale(1)',
    );
  } finally { host.dispose(); }
});

test('M1508: clip-path polygon/circle/inset/ellipse serialize from structured shapes', () => {
  const { doc, host } = makeHost(
    '.poly { clip-path: polygon(0% 0%,100% 0%,50% 100%); }'
    + '.evenodd { clip-path: polygon(evenodd, 0 0, 10px 0, 0 10px); }'
    + '.circ { clip-path: circle(50% at left 10px center); }'
    + '.inset { clip-path: inset(10px 20% round 5px 10px / 3px); }'
    + '.ell { clip-path: ellipse(40px 20% at center top); }'
    + '.none { clip-path: none; }',
    '<div id="poly" class="poly"></div><div id="eo" class="evenodd"></div><div id="ci" class="circ"></div>'
    + '<div id="ins" class="inset"></div><div id="ell" class="ell"></div><div id="non" class="none"></div>',
  );
  try {
    const win = host.window;
    const cases = {
      poly: 'polygon(0% 0%, 100% 0%, 50% 100%)',
      eo: 'polygon(evenodd, 0px 0px, 10px 0px, 0px 10px)',
      ci: 'circle(50% at left 10px center)',
      ins: 'inset(10px 20% round 5px 10px / 3px)',
      ell: 'ellipse(40px 20% at center top)',
      non: 'none',
    };
    for (const [id, expected] of Object.entries(cases)) {
      const s = win.getComputedStyle(doc.getElementById(id));
      noObjectLeak(s.clipPath);
      assert.equal(s.clipPath, expected, `#${id} clipPath`);
      assert.equal(s.getPropertyValue('clip-path'), expected, `#${id} getPropertyValue('clip-path')`);
      assert.equal(s.getPropertyValue('clipPath'), expected, `#${id} getPropertyValue('clipPath')`);
    }
  } finally { host.dispose(); }
});

test('M1508: border and per-side shorthands compose from cascaded longhands', () => {
  const { doc, host } = makeHost(
    '.a { border: 2px solid rgb(10,20,30); }'
    + '.b { border: 2px solid rgb(10,20,30); border-top: 5px dashed red; }'
    + '.c { border: 2px solid red; border-left-width: 9px; }',
    '<div id="a" class="a"></div><div id="b" class="b"></div><div id="c" class="c"></div>',
  );
  try {
    const win = host.window;
    const a = win.getComputedStyle(doc.getElementById('a'));
    noObjectLeak(a.borderTop);
    assert.equal(a.border, '2px solid rgb(10, 20, 30)');
    assert.equal(a.borderTop, '2px solid rgb(10, 20, 30)');
    assert.equal(a.borderRight, '2px solid rgb(10, 20, 30)');
    assert.equal(a.getPropertyValue('border'), a.border);
    assert.equal(a.getPropertyValue('border-top'), a.borderTop);

    const b = win.getComputedStyle(doc.getElementById('b'));
    assert.equal(b.borderTop, '5px dashed rgb(255, 0, 0)');

    assert.equal(b.borderTopWidth, '5px');
    assert.equal(b.borderRightWidth, '2px');
    assert.equal(b.border, '', 'non-uniform sides: border shorthand is empty, per-side values stay exact');
    // StyleRecord v2 carries ONE border style and ONE border color word shared
    // by all four sides, so `border-top: 5px dashed red` supplies the row's
    // style/color for every side while the per-side width words stay exact.
    assert.equal(b.borderLeft, '2px dashed rgb(255, 0, 0)');
    assert.equal(b.borderTopStyle, 'dashed');
    assert.equal(b.borderLeftStyle, 'dashed');

    const c = win.getComputedStyle(doc.getElementById('c'));
    assert.equal(c.borderLeftWidth, '9px');
    assert.equal(c.borderTopWidth, '2px');
    assert.equal(c.borderLeft, '9px solid rgb(255, 0, 0)');
    assert.equal(c.border, '');
  } finally { host.dispose(); }
});

test('M1508: outline shorthand and longhands serialize, medium resolves, none style zeroes width', () => {
  const { doc, host } = makeHost(
    '.a { outline: 3px dotted blue; outline-width: 6px; outline-style: solid; outline-color: rgb(1,2,3); outline-offset: 4px; }'
    + '.b { outline: 2px solid blue; }'
    + '.c { outline: none; }'
    + '.d { outline-width: medium; outline-style: solid; }'
    + '.e { outline-style: solid; }'
    + '.f { }',
    '<div id="a" class="a"></div><div id="b" class="b"></div><div id="c" class="c"></div>'
    + '<div id="d" class="d"></div><div id="e" class="e"></div><div id="f" class="f"></div>',
  );
  try {
    const win = host.window;
    // The v2 contract carries only the outline style code + a width-present
    // flag: the exact outline width/color are not representable, so a non-none
    // outline serializes with the medium (3px) convention and the element's
    // computed `color`. outline-offset IS carried and resolved, so the declared
    // 4px offset reads back exactly.
    const a = win.getComputedStyle(doc.getElementById('a'));
    noObjectLeak(a.outline);
    assert.equal(a.outline, '3px solid rgb(0, 0, 0)');
    assert.equal(a.outlineWidth, '3px');
    assert.equal(a.outlineStyle, 'solid');
    assert.equal(a.outlineColor, 'rgb(0, 0, 0)');
    assert.equal(a.outlineOffset, '4px');
    assert.equal(a.getPropertyValue('outline'), a.outline);
    assert.equal(a.getPropertyValue('outline-width'), '3px');
    assert.equal(a.getPropertyValue('outline-offset'), '4px');

    const b = win.getComputedStyle(doc.getElementById('b'));
    assert.equal(b.outline, '3px solid rgb(0, 0, 0)');
    assert.equal(b.outlineWidth, '3px');

    const c = win.getComputedStyle(doc.getElementById('c'));
    assert.equal(c.outline, '');
    assert.equal(c.outlineWidth, '0px');
    assert.equal(c.outlineStyle, 'none');

    const d = win.getComputedStyle(doc.getElementById('d'));
    assert.equal(d.outlineWidth, '3px', 'outline-width: medium resolves to 3px');
    assert.equal(d.outline, '3px solid rgb(0, 0, 0)');

    const e = win.getComputedStyle(doc.getElementById('e'));
    assert.equal(e.outlineWidth, '3px', 'default outline width is medium (3px)');
    assert.equal(e.outline, '3px solid rgb(0, 0, 0)');

    const f = win.getComputedStyle(doc.getElementById('f'));
    assert.equal(f.outline, '');
    assert.equal(f.outlineWidth, '0px');
    assert.equal(f.outlineStyle, 'none');
  } finally { host.dispose(); }
});

test('M1508: dynamic none<->shadow changes poll live and old snapshots stay frozen', () => {
  const { doc, host } = makeHost(
    '.a { }',
    '<div id="x" class="a"></div>',
  );
  try {
    const el = doc.getElementById('x');
    const win = host.window;
    const first = win.getComputedStyle(el);
    assert.equal(first.boxShadow, 'none');
    assert.equal(first.filter, 'none');

    el.style.boxShadow = '3px 4px 5px rgb(1,2,3)';
    el.style.filter = 'blur(3px)';
    const second = win.getComputedStyle(el);
    noObjectLeak(second.boxShadow);
    assert.equal(second.boxShadow, '3px 4px 5px rgb(1, 2, 3)');
    assert.equal(second.filter, 'blur(3px)');
    assert.equal(first.boxShadow, 'none', 'returned snapshot is frozen against later mutation');

    second.boxShadow = 'hacked';
    assert.equal(second.boxShadow, '3px 4px 5px rgb(1, 2, 3)', 'snapshot writes are ignored');

    el.style.boxShadow = 'none';
    el.style.filter = 'none';
    const third = win.getComputedStyle(el);
    assert.equal(third.boxShadow, 'none');
    assert.equal(third.filter, 'none');
    assert.equal(second.boxShadow, '3px 4px 5px rgb(1, 2, 3)', 'older snapshot still frozen');
  } finally { host.dispose(); }
});

test('M1508: custom var() shadow, filter and clip resolve through the cascade', () => {
  const { doc, host } = makeHost(
    ':root { --sh: inset 2px 3px 4px 1px rgb(0,0,255); --f: blur(4px) brightness(1.2); --cp: circle(50% at center); }'
    + '.a { box-shadow: var(--sh); filter: var(--f); clip-path: var(--cp); }',
    '<div id="x" class="a"></div>',
  );
  try {
    const s = host.window.getComputedStyle(doc.getElementById('x'));
    noObjectLeak(s.boxShadow);
    noObjectLeak(s.filter);
    noObjectLeak(s.clipPath);
    assert.equal(s.boxShadow, 'inset 2px 3px 4px 1px rgb(0, 0, 255)');
    assert.equal(s.filter, 'blur(4px) brightness(1.2)');
    assert.equal(s.clipPath, 'circle(50%)');
  } finally { host.dispose(); }
});

test('M1508: pseudo-element visual shorthands resolve through the pseudo cascade', () => {
  const { doc, host } = makeHost(
    '.a::before { content: "x"; box-shadow: 1px 1px red; outline: 2px solid blue; filter: blur(3px); }',
    '<div id="x" class="a"></div>',
  );
  try {
    const before = host.window.getComputedStyle(doc.getElementById('x'), '::before');
    noObjectLeak(before.boxShadow);
    noObjectLeak(before.outline);
    assert.equal(before.boxShadow, '1px 1px rgb(255, 0, 0)');
    assert.equal(before.filter, 'blur(3px)');
    assert.equal(before.outline, '3px solid rgb(0, 0, 0)');
    assert.equal(before.outlineWidth, '3px');
    assert.equal(before.outlineStyle, 'solid');
  } finally { host.dispose(); }
});

test('M1508: mutation teeth - wrong-slot or object-stringifying serializers fail loudly', () => {
  const { doc, host } = makeHost(
    '.a { box-shadow: 7px 8px 9px 1px rgba(10,20,30,0.25); filter: blur(7px); clip-path: inset(1px 2px); }',
    '<div id="x" class="a"></div>',
  );
  try {
    const el = doc.getElementById('x');
    const s = host.window.getComputedStyle(el);
    // Exact px/color substrings: a serializer reading the wrong slot (e.g.
    // always "none") or stringifying the side object fails here.
    assert.ok(s.boxShadow.includes('7px 8px 9px 1px'), `boxShadow missing lengths: ${s.boxShadow}`);
    assert.ok(s.boxShadow.includes('rgba(10, 20, 30, 0.25)'), `boxShadow missing color: ${s.boxShadow}`);
    assert.ok(s.filter.includes('blur(7px)'), `filter missing blur: ${s.filter}`);
    assert.ok(s.clipPath.includes('inset(1px 2px)'), `clipPath missing inset: ${s.clipPath}`);
    for (const value of [s.boxShadow, s.textShadow, s.filter, s.backdropFilter, s.clipPath, s.borderTop, s.outline]) {
      noObjectLeak(value);
    }
    // The structured kernel data really exists underneath (real cascade,
    // not a mocked snapshot): the live facade carries the same layers.
    const facade = kernelFacade(host);
    const shadows = facade.getStyleShadows(el);
    assert.ok(shadows && shadows.boxShadow.length === 1 && shadows.boxShadow[0].offsetX === 7);
    const box = facade.getComputedBox(el);
    assert.ok(box && Array.isArray(box.filter) && box.filter[0].type === 'blur' && box.filter[0].value === 7);
    assert.ok(box && box.clipPath && box.clipPath.type === 'inset');
  } finally { host.dispose(); }
});

test('M1508 R1 P2-1: border-color row word applies one color to all sides and never leaks raw text', () => {
  const { doc, host } = makeHost(
    '.d { border-color: red; border-style: solid; border-width: 1px; }'
    + '.m { border-color: red blue; border-style: solid; border-width: 1px; }'
    + '.o { border-color: red; border-style: solid; border-width: 1px; border-top-color: green; }',
    '<div id="d" class="d"></div><div id="m" class="m"></div><div id="o" class="o"></div>',
  );
  try {
    const win = host.window;
    // Single declared color: the v2 border-color word is shared by all four
    // sides and collapse4 renders the single token.
    const d = win.getComputedStyle(doc.getElementById('d'));
    noObjectLeak(d.borderTopColor);
    assert.equal(d.borderTopColor, 'rgb(255, 0, 0)');
    assert.equal(d.borderRightColor, 'rgb(255, 0, 0)');
    assert.equal(d.borderBottomColor, 'rgb(255, 0, 0)');
    assert.equal(d.borderLeftColor, 'rgb(255, 0, 0)');
    assert.equal(d.borderColor, 'rgb(255, 0, 0)');
    assert.equal(d.borderTop, '1px solid rgb(255, 0, 0)');
    assert.equal(d.border, '1px solid rgb(255, 0, 0)', 'uniform sides collapse to the border shorthand');

    // The v2 row carries ONE border-color word (per-side colors are not
    // representable): a multi-token border-color shorthand must never leak raw
    // text into any side and every side reads the same row color.
    const m = win.getComputedStyle(doc.getElementById('m'));
    noObjectLeak(m.borderTop);
    assert.ok(!m.borderTop.includes('red blue'), 'raw multi-token text must not leak into a side');
    assert.ok(!m.borderColor.includes('red blue'), 'raw multi-token text must not leak into the shorthand');
    assert.equal(m.borderRightColor, m.borderTopColor);
    assert.equal(m.borderBottomColor, m.borderTopColor);
    assert.equal(m.borderLeftColor, m.borderTopColor);
    assert.equal(m.borderColor, m.borderTopColor);

    // Per-side color longhands are likewise not representable in the single
    // color word: all four sides stay uniform and the shorthand agrees.
    const o = win.getComputedStyle(doc.getElementById('o'));
    noObjectLeak(o.borderTopColor);
    assert.equal(o.borderRightColor, o.borderTopColor);
    assert.equal(o.borderBottomColor, o.borderTopColor);
    assert.equal(o.borderLeftColor, o.borderTopColor);
    assert.equal(o.borderColor, o.borderTopColor);
    assert.equal(o.borderTop, `1px solid ${o.borderTopColor}`);
  } finally { host.dispose(); }
});

test('M1508 R1 P2-1: multi-value border-width replicates per side; border-style is one row word', () => {
  const { doc, host } = makeHost(
    '.e { border-width: 1px 3px; border-style: solid; border-color: red; }'
    + '.s { border-width: 1px; border-style: solid dashed; border-color: red; }',
    '<div id="e" class="e"></div><div id="s" class="s"></div>',
  );
  try {
    const s = host.window.getComputedStyle(doc.getElementById('e'));
    noObjectLeak(s.borderTop);
    assert.equal(s.borderTopWidth, '1px');
    assert.equal(s.borderRightWidth, '3px');
    assert.equal(s.borderBottomWidth, '1px');
    assert.equal(s.borderLeftWidth, '3px');
    assert.equal(s.borderTopStyle, 'solid');
    assert.equal(s.borderRightStyle, 'solid');
    assert.equal(s.borderBottomStyle, 'solid');
    assert.equal(s.borderLeftStyle, 'solid');
    assert.equal(s.getPropertyValue('border-width'), '1px 3px');
    assert.equal(s.borderStyle, 'solid');
    assert.equal(s.borderTop, '1px solid rgb(255, 0, 0)');
    assert.equal(s.borderRight, '3px solid rgb(255, 0, 0)');
    assert.equal(s.border, '', 'non-uniform widths: border shorthand is empty');

    // The v2 row carries ONE border-style word for all four sides; a
    // multi-token border-style shorthand is not representable and never leaks
    // raw text into a side.
    const multi = host.window.getComputedStyle(doc.getElementById('s'));
    noObjectLeak(multi.borderTop);
    assert.ok(!multi.borderTop.includes('solid dashed'), 'raw multi-token style text must not leak');
    assert.equal(multi.borderRightStyle, multi.borderTopStyle);
    assert.equal(multi.borderBottomStyle, multi.borderTopStyle);
    assert.equal(multi.borderLeftStyle, multi.borderTopStyle);
    assert.equal(multi.borderStyle, multi.borderTopStyle);
  } finally { host.dispose(); }
});

test('M1508 R1 P2-2: single border-style/color word stays uniform across sides (top wins)', () => {
  const { doc, host } = makeHost(
    '.b { border: 2px solid rgb(10,20,30); border-top: 5px dashed red; }'
    + '.a { border: 2px solid rgb(10,20,30); }',
    '<div id="b" class="b"></div><div id="a" class="a"></div>',
  );
  try {
    const win = host.window;
    // The v2 contract carries one border style word and one border color word
    // shared by all four sides; the row takes the top side's declared style and
    // color, while the per-side width words stay exact.
    const b = win.getComputedStyle(doc.getElementById('b'));
    assert.equal(b.borderTopColor, 'rgb(255, 0, 0)');
    assert.equal(b.borderRightColor, 'rgb(255, 0, 0)');
    assert.equal(b.borderColor, 'rgb(255, 0, 0)');
    assert.equal(b.borderTopStyle, 'dashed');
    assert.equal(b.borderRightStyle, 'dashed');
    assert.equal(b.borderTopWidth, '5px');
    assert.equal(b.borderRightWidth, '2px');
    assert.equal(b.borderTop, '5px dashed rgb(255, 0, 0)');
    assert.equal(b.borderRight, '2px dashed rgb(255, 0, 0)');
    assert.equal(b.border, '', 'non-uniform widths: border shorthand is empty');

    const a = win.getComputedStyle(doc.getElementById('a'));
    assert.equal(a.borderColor, 'rgb(10, 20, 30)', 'uniform sides collapse to the single color');
    assert.equal(a.border, '2px solid rgb(10, 20, 30)');
  } finally { host.dispose(); }
});

test('M1508 R1 neighbor: border none/hidden computes width 0px (CSS 2.1 computed border-width)', () => {
  const { doc, host } = makeHost(
    '.n { border: none; } .h { border: 2px hidden red; } .s { border: 2px solid red; }',
    '<div id="n" class="n"></div><div id="h" class="h"></div><div id="s" class="s"></div>',
  );
  try {
    const win = host.window;
    const n = win.getComputedStyle(doc.getElementById('n'));
    assert.equal(n.borderTopStyle, 'none');
    assert.equal(n.borderTopWidth, '0px');
    assert.equal(n.borderRightWidth, '0px');
    assert.equal(n.borderTop, '0px none rgb(0, 0, 0)');
    assert.equal(n.border, '0px none rgb(0, 0, 0)');
    assert.equal(n.getPropertyValue('border-width'), '0px');

    // The single v2 border-style word has four codes (none/solid/dashed/
    // dotted): `hidden` collapses onto the none code and the defaulted width
    // computes to 0px (CSS 2.1 computed border-width), keeping the color word.
    const h = win.getComputedStyle(doc.getElementById('h'));
    assert.equal(h.borderTopStyle, 'none');
    assert.equal(h.borderTopWidth, '0px');
    assert.equal(h.borderTop, '0px none rgb(255, 0, 0)');

    const s = win.getComputedStyle(doc.getElementById('s'));
    assert.equal(s.borderTopWidth, '2px', 'solid sides keep their declared width');
    assert.equal(s.borderTop, '2px solid rgb(255, 0, 0)');
  } finally { host.dispose(); }
});
