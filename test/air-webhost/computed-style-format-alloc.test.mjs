// M749: computed-style hot-path formatter allocation reduction equivalence.
// The formatters in src/air-webhost/computed-style.mjs (shadow lists, filter
// chains, clip-path shapes, animation/transition longhands, transform matrix
// and gradients) serialize with loop-based string building instead of
// intermediate arrays / map / filter / join. These tests pin the exact CSS
// string output and property cache semantics through the real Rust style
// kernel + VirtualDocument host (no mock resolver), pure Node.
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

function noObjectLeak(value) {
  assert.equal(typeof value, 'string', `expected string, got ${typeof value}`);
  assert.ok(!value.includes('[object Object]'), `leaked object stringification: ${value}`);
  assert.ok(!value.includes('undefined'), `leaked undefined: ${value}`);
  assert.ok(!value.includes('NaN'), `leaked NaN: ${value}`);
}

test('M749: shadow list formatter keeps layer order, inset keyword, blur/spread elision and color', () => {
  const { doc, host } = makeHost(
    '.a { box-shadow: 0 0 18px 4px rgba(255, 0, 0, 0.5), inset 2px 3px 4px 1px rgb(0, 0, 255), 5px 6px red; }'
    + '.b { box-shadow: none; }'
    + '.c { text-shadow: 1px 2px 3px red, 0 0 5px rgba(0, 255, 0, 0.8); }'
    + '.d { text-shadow: none; }',
    '<div id="a" class="a"></div><div id="b" class="b"></div>'
    + '<div id="c" class="c"></div><div id="d" class="d"></div>',
  );
  try {
    const win = host.window;
    const a = win.getComputedStyle(doc.getElementById('a'));
    noObjectLeak(a.boxShadow);
    assert.equal(
      a.boxShadow,
      '0px 0px 18px 4px rgba(255, 0, 0, 0.5), inset 2px 3px 4px 1px rgb(0, 0, 255), 5px 6px rgb(255, 0, 0)',
    );
    assert.equal(a.getPropertyValue('box-shadow'), a.boxShadow);
    assert.equal(a.getPropertyValue('boxShadow'), a.boxShadow);
    assert.equal(win.getComputedStyle(doc.getElementById('b')).boxShadow, 'none');
    const c = win.getComputedStyle(doc.getElementById('c'));
    noObjectLeak(c.textShadow);
    assert.equal(c.textShadow, '1px 2px 3px rgb(255, 0, 0), 0px 0px 5px rgba(0, 255, 0, 0.8)');
    assert.equal(win.getComputedStyle(doc.getElementById('d')).textShadow, 'none');
  } finally { host.dispose(); }
});

test('M749: filter list formatter keeps function order and spacing including drop-shadow', () => {
  const { doc, host } = makeHost(
    '.a { font-size: 20px; filter: blur(0.5em) brightness(120%) hue-rotate(90deg) drop-shadow(1px 2px 3px red) opacity(50%) grayscale(1); }'
    + '.b { backdrop-filter: blur(2px) saturate(150%); }'
    + '.c { filter: none; backdrop-filter: none; }'
    + '.d { filter: drop-shadow(2px 3px red); }',
    '<div id="a" class="a"></div><div id="b" class="b"></div>'
    + '<div id="c" class="c"></div><div id="d" class="d"></div>',
  );
  try {
    const win = host.window;
    const a = win.getComputedStyle(doc.getElementById('a'));
    noObjectLeak(a.filter);
    assert.equal(
      a.filter,
      'blur(10px) brightness(1.2) hue-rotate(90deg) drop-shadow(1px 2px 3px rgb(255, 0, 0)) opacity(0.5) grayscale(1)',
    );
    assert.equal(a.getPropertyValue('filter'), a.filter);
    const b = win.getComputedStyle(doc.getElementById('b'));
    noObjectLeak(b.backdropFilter);
    assert.equal(b.backdropFilter, 'blur(2px) saturate(1.5)');
    assert.equal(b.getPropertyValue('backdrop-filter'), b.backdropFilter);
    const c = win.getComputedStyle(doc.getElementById('c'));
    assert.equal(c.filter, 'none');
    assert.equal(c.backdropFilter, 'none');
    const d = win.getComputedStyle(doc.getElementById('d'));
    assert.equal(d.filter, 'drop-shadow(2px 3px rgb(255, 0, 0))', 'zero blur drop-shadow omits blur');
  } finally { host.dispose(); }
});

test('M749: clip-path formatter keeps polygon/evenodd/inset/circle/ellipse text exact', () => {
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
    }
  } finally { host.dispose(); }
});

test('M749: animation and transition longhands join multi-record lists with exact separators', () => {
  const { doc, host } = makeHost(
    '.a { animation-name: spin, fade; animation-duration: 0.2s, 0.3s; animation-delay: -0.1s, 0s;'
    + ' animation-timing-function: linear, ease-in; animation-iteration-count: 2, infinite;'
    + ' animation-direction: alternate, normal; animation-fill-mode: forwards, none;'
    + ' animation-play-state: paused, running; }'
    + '.b { transition-property: width, height; transition-duration: .2s, .4s;'
    + ' transition-delay: 0s, .1s; transition-timing-function: ease, linear; }',
    '<div id="a" class="a"></div><div id="b" class="b"></div>',
  );
  try {
    const win = host.window;
    const a = win.getComputedStyle(doc.getElementById('a'));
    assert.equal(a.getPropertyValue('animation-name'), 'spin, fade');
    assert.equal(a.getPropertyValue('animation-duration'), '0.2s, 0.3s');
    assert.equal(a.getPropertyValue('animation-delay'), '-0.1s, 0s');
    assert.equal(a.getPropertyValue('animation-timing-function'), 'linear, ease-in');
    assert.equal(a.getPropertyValue('animation-iteration-count'), '2, infinite');
    assert.equal(a.getPropertyValue('animation-direction'), 'alternate, normal');
    assert.equal(a.getPropertyValue('animation-fill-mode'), 'forwards, none');
    assert.equal(a.getPropertyValue('animation-play-state'), 'paused, running');
    const b = win.getComputedStyle(doc.getElementById('b'));
    assert.equal(b.getPropertyValue('transition-property'), 'width, height');
    assert.equal(b.getPropertyValue('transition-duration'), '0.2s, 0.4s');
    assert.equal(b.getPropertyValue('transition-delay'), '0s, 0.1s');
    assert.equal(b.getPropertyValue('transition-timing-function'), 'ease, linear');
  } finally { host.dispose(); }
});

test('M749: transform matrix and gradient formatters keep comma/space formatting', () => {
  const { doc, host } = makeHost(
    '.a { transform: translate(10px, 4px) scale(2); }'
    + '.b { transform: scale(0.3); }'
    + '.c { background-image: linear-gradient(90deg, rgb(255, 0, 0) 0%, rgb(0, 0, 255) 100%); }'
    + '.d { background-image: linear-gradient(rgb(1, 2, 3), rgba(0, 0, 0, 0.5)); }',
    '<div id="a" class="a"></div><div id="b" class="b"></div>'
    + '<div id="c" class="c"></div><div id="d" class="d"></div>',
  );
  try {
    const win = host.window;
    const a = win.getComputedStyle(doc.getElementById('a'));
    noObjectLeak(a.transform);
    assert.equal(a.transform, 'matrix(2, 0, 0, 2, 10, 4)');
    assert.equal(a.getPropertyValue('transform'), a.transform);
    const b = win.getComputedStyle(doc.getElementById('b'));
    assert.equal(b.transform, 'matrix(0.3, 0, 0, 0.3, 0, 0)', 'float32 0.3 keeps ~7 significant digits');
    const c = win.getComputedStyle(doc.getElementById('c'));
    noObjectLeak(c.backgroundImage);
    assert.equal(c.backgroundImage, 'linear-gradient(90deg, rgb(255, 0, 0) 0%, rgb(0, 0, 255) 100%)');
    const d = win.getComputedStyle(doc.getElementById('d'));
    assert.equal(d.backgroundImage, 'linear-gradient(rgb(1, 2, 3), rgba(0, 0, 0, 0.5))');
  } finally { host.dispose(); }
});

test('M749: formatted values stay cached on the snapshot and frozen against later mutations', () => {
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
    assert.equal(first.clipPath, 'none');

    el.style.boxShadow = '3px 4px 5px rgb(1, 2, 3)';
    el.style.filter = 'drop-shadow(1px 2px 3px red) blur(2px)';
    const second = win.getComputedStyle(el);
    noObjectLeak(second.boxShadow);
    noObjectLeak(second.filter);
    assert.equal(second.boxShadow, '3px 4px 5px rgb(1, 2, 3)');
    assert.equal(second.filter, 'drop-shadow(1px 2px 3px rgb(255, 0, 0)) blur(2px)');
    assert.equal(second.getPropertyValue('box-shadow'), second.boxShadow);
    assert.equal(second.getPropertyValue('filter'), second.filter);
    assert.equal(first.boxShadow, 'none', 'older snapshot stays frozen');
    assert.equal(first.filter, 'none', 'older snapshot stays frozen');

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
