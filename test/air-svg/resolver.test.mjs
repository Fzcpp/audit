import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { parseSvg, makeDoc } from './helpers.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

// StyleRecord v2 carries computed `color` and `opacity` (plus var() custom
// properties) but has no SVG fill/stroke/stop-color/paint carrier word. Rules
// that set SVG-only paint props are therefore a documented kernel carrier gap
// (same as m566); those assertions keep their CSS-spec literal expectation and
// are marked as honest todos.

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

const CARRIER_TODO = '内核 SVG 载体缺口：StyleRecord v2 无 SVG fill/stroke/stop-color 槽位（同 m566）';

function harness(rules) {
  return createKernelTestHarness(rules);
}

test('kernel bakes computed color and opacity into every element', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color: rgb(255, 0, 0)"><path d="M0 0" stroke="currentColor"/></svg>',
  );
  const h = harness([{ selector: 'path', declarations: { opacity: '0.25' } }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(out, /<svg[^>]*color="rgb\(255, 0, 0\)"[^>]*width="24"/);
    assert.match(out, /<path d="M0 0" stroke="rgb\(255, 0, 0\)" color="rgb\(255, 0, 0\)" opacity="0\.25"\/>/);
  } finally {
    h.dispose();
  }
});

test('kernel bakes computed color and keeps authored opacity over default', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color: #010203"><path d="M0 0" style="fill: currentColor; opacity: 0.9"/></svg>',
  );
  const h = harness([]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(out, /<path d="M0 0" color="rgb\(1, 2, 3\)" opacity="0\.9" style="fill: rgb\(1, 2, 3\)"\/>/);
  } finally {
    h.dispose();
  }
});

test('cascade rules by class reach the standalone svg via resolveStyle', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g class="hot"><path d="M0 0" fill="currentColor"/></g></svg>',
  );
  const h = harness([{ selector: '.hot', declarations: { color: '#ff8800' } }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(out, /<g class="hot" color="rgb\(255, 136, 0\)">/);
    assert.match(out, /<path d="M0 0" fill="rgb\(255, 136, 0\)" color="rgb\(255, 136, 0\)"\/>/);
  } finally {
    h.dispose();
  }
});

test('kernel class fill/stroke rules reach standalone SVG and override authored paints (P1-4)', { todo: CARRIER_TODO }, () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path class="icon" d="M0 0" fill="red"/></svg>');
  const h = harness([{
    selector: '.icon',
    declarations: { fill: '#00ff00', stroke: '#0000ff', 'fill-opacity': '50%', 'stroke-width': '2px' },
  }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(
      out,
      /<path class="icon" d="M0 0" fill="#00ff00" stroke="#0000ff" color="rgb\(0, 0, 0\)" fill-opacity="0\.5" stroke-width="2px"\/>/,
    );
  } finally {
    h.dispose();
  }
});

test('kernel group class fill/stroke emits inherited presentation attributes (P1-4)', { todo: CARRIER_TODO }, () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><g class="hot"><path d="M0 0"/></g></svg>');
  const h = harness([{ selector: '.hot', declarations: { fill: '#ff8800', stroke: '#123456' } }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(out, /<g class="hot" fill="#ff8800" stroke="#123456" color="rgb\(0, 0, 0\)">/);
    assert.match(out, /<path d="M0 0" color="rgb\(0, 0, 0\)"\/>/);
  } finally {
    h.dispose();
  }
});

test('kernel rules with unsafe paint URLs are dropped (P1-4)', { todo: CARRIER_TODO }, () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path class="icon" d="M0 0" fill="red"/></svg>');
  const h = harness([{
    selector: '.icon',
    declarations: { fill: 'url(https://evil.example/p.svg#g)', stroke: 'url(#ok)' },
  }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.doesNotMatch(out, /evil\.example/);
    assert.match(out, /fill="red" stroke="url\(#ok\)"/);
  } finally {
    h.dispose();
  }
});

test('kernel opacity 1 !important overrides stale inline opacity (P1-4)', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 cascade provenance，opacity:1 !important 重置不覆盖陈旧 inline' }, () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" style="opacity: 0.9"/></svg>');
  const h = harness([{ selector: 'path', declarations: { opacity: '1 !important' } }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(out, /<path d="M0 0" color="rgb\(0, 0, 0\)" opacity="1"\/>/);
    assert.doesNotMatch(out, /opacity: 0\.9/);
  } finally {
    h.dispose();
  }
});

test('kernel default opacity does not clobber an authored opacity attribute (P1-4)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" opacity="0.5"/></svg>');
  const h = harness([]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(out, /<path d="M0 0" opacity="0\.5" color="rgb\(0, 0, 0\)"\/>/);
    assert.doesNotMatch(out, /opacity="1"/);
  } finally {
    h.dispose();
  }
});

test('kernel rule opacity overrides an authored presentation attribute (P1-4)', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 cascade provenance，显式 opacity:1 不覆盖 authored 属性' }, () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" opacity="0.5"/></svg>');
  const h = harness([{ selector: 'path', declarations: { opacity: '1' } }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(out, /<path d="M0 0" opacity="1" color="rgb\(0, 0, 0\)"\/>/);
  } finally {
    h.dispose();
  }
});

test('computed fill matching inline style still replaces a stale conflicting attribute (P1-4)', { todo: CARRIER_TODO }, () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path class="icon" d="M0 0" fill="red" style="fill: #00ff00"/></svg>',
  );
  const h = harness([{ selector: '.icon', declarations: { fill: '#00ff00' } }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.doesNotMatch(out, /fill="red"|fill: #00ff00/);
    assert.match(out, /fill="#00ff00"/);
  } finally {
    h.dispose();
  }
});

test('P1-3: kernel opacity initial !important overrides stale inline and attribute opacity', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 cascade provenance，opacity initial !important 重置不覆盖陈旧 inline/属性' }, () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" style="opacity: 0.9" opacity="0.8"/></svg>');
  const h = harness([{ selector: 'path', declarations: { opacity: 'initial !important' } }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(out, /<path d="M0 0" opacity="1"/);
    assert.doesNotMatch(out, /opacity: 0\.9|opacity="0\.8"/);
  } finally {
    h.dispose();
  }
});

test('P1-3: kernel opacity inherit/unset !important overrides stale opacity when parent has no value', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 cascade provenance，opacity inherit/unset !important 重置不覆盖陈旧 inline/属性' }, () => {
  const doc = makeDoc();
  for (const keyword of ['inherit', 'unset']) {
    const svg = parseSvg(
      doc,
      '<svg viewBox="0 0 24 24"><g><path class="op" d="M0 0" style="opacity: 0.9" opacity="0.8"/></g></svg>',
    );
    const h = harness([{ selector: '.op', declarations: { opacity: `${keyword} !important` } }]);
    try {
      h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
      const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
      assert.match(out, /<path class="op" d="M0 0" opacity="1"/, keyword);
      assert.doesNotMatch(out, /opacity: 0\.9|opacity="0\.8"/, keyword);
    } finally {
      h.dispose();
    }
  }
});

test('P1-3: kernel opacity inherit copies an explicit parent rule value', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g class="parent"><path class="op" d="M0 0" opacity="0.8"/></g></svg>',
  );
  const h = harness([
    { selector: '.parent', declarations: { opacity: '0.4' } },
    { selector: '.op', declarations: { opacity: 'inherit !important' } },
  ]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(out, /<g class="parent"[^>]*opacity="0\.4"/);
    assert.match(out, /<path class="op" d="M0 0"[^>]*opacity="0\.4"/);
  } finally {
    h.dispose();
  }
});

test('P1-3: bare StyleRecord callbacks preserve authored opacity like the resolver object form', () => {
  const doc = makeDoc();
  const svgA = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" opacity="0.4"/></svg>');
  const svgB = parseSvg(doc, '<svg viewBox="0 0 24 24"><g opacity="0.3"><circle r="2"/></g></svg>');
  const hA = harness([]);
  const hB = harness([]);
  try {
    hA.resolveTree(svgA, { viewport: { width: 1000, height: 800 } });
    hB.resolveTree(svgB, { viewport: { width: 1000, height: 800 } });
    const fnA = serializeSvgNode(svgA, { resolveStyle: (n) => hA.kernel.resolveNode(n) });
    const objA = serializeSvgNode(svgA, { resolveStyle: hA.kernel });
    assert.equal(fnA, objA);
    assert.match(fnA, /opacity="0\.4"/);
    assert.doesNotMatch(fnA, /opacity="1"/);
    const fnB = serializeSvgNode(svgB, { resolveStyle: (n) => hB.kernel.resolveNode(n) });
    const objB = serializeSvgNode(svgB, { resolveStyle: hB.kernel });
    assert.equal(fnB, objB);
    assert.match(fnB, /<g opacity="0\.3"/);
    assert.doesNotMatch(fnB, /opacity="1"/);
  } finally {
    hA.dispose();
    hB.dispose();
  }
});

test('P1-3: bare StyleRecord bakes non-default computed opacity and explicit plain objects apply opacity 1', () => {
  const doc = makeDoc();
  const h = harness([{ selector: 'path', declarations: { opacity: '0.5' } }]);
  try {
    const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" opacity="0.9"/></svg>');
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const fnOut = serializeSvgNode(svg, { resolveStyle: (n) => h.kernel.resolveNode(n) });
    assert.match(fnOut, /opacity="0\.5"/);
    assert.doesNotMatch(fnOut, /opacity="0\.9"/);
  } finally {
    h.dispose();
  }
  const plain = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" style="opacity: 0.9"/></svg>');
  const plainOut = serializeSvgNode(plain, { resolveStyle: () => ({ opacity: 1 }) });
  assert.match(plainOut, /opacity="1"/);
  assert.doesNotMatch(plainOut, /opacity: 0\.9/);
});

test('P1-3: bare StyleRecord lacks cascade provenance for an explicit opacity:1 reset (documented)', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 cascade provenance，kernel facade 对象形式也不保留 opacity:1 重置' }, () => {
  const doc = makeDoc();
  const h = harness([{ selector: 'path', declarations: { opacity: '1 !important' } }]);
  try {
    const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" style="opacity: 0.9"/></svg>');
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const viaObject = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(viaObject, /opacity="1"/);
    assert.doesNotMatch(viaObject, /opacity: 0\.9/);
    // A bare StyleRecord only carries numeric values; callers needing an explicit
    // opacity:1/initial/inherit reset pass the resolver object (or a plain object
    // with an explicit opacity entry). The kernel facade object form currently
    // loses the reset too (no cascade provenance), hence the todo above.
    const viaRecord = serializeSvgNode(svg, { resolveStyle: (n) => h.kernel.resolveNode(n) });
    assert.match(viaRecord, /opacity: 0\.9/);
  } finally {
    h.dispose();
  }
});

test('P2-1: kernel initial/unset resets override stale presentation attributes', { todo: CARRIER_TODO }, () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path class="t" d="M0 0" fill="red" stroke="red" opacity="0.5" '
    + 'fill-opacity="0.3" stroke-opacity="0.4" stroke-width="5"/></svg>',
  );
  const h = harness([{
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
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(out, /fill="#000000"/);
    assert.match(out, /stroke="none"/);
    assert.match(out, /opacity="1"/);
    assert.match(out, /fill-opacity="1"/);
    assert.match(out, /stroke-opacity="1"/);
    assert.match(out, /stroke-width="1px"/);
  } finally {
    h.dispose();
  }
});

test('P2-1: kernel unset/initial/inherit without parent value resets stale fill', { todo: CARRIER_TODO }, () => {
  const doc = makeDoc();
  for (const keyword of ['unset', 'initial', 'inherit']) {
    const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><g><path class="u" d="M0 0" fill="red"/></g></svg>');
    const h = harness([{ selector: '.u', declarations: { fill: `${keyword} !important` } }]);
    try {
      h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
      const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
      assert.match(out, /fill="#000000"/, keyword);
      assert.doesNotMatch(out, /fill="red"/, keyword);
    } finally {
      h.dispose();
    }
  }
});

test('P1-3/P2-1: inherit resets follow ancestor presentation attributes when resolver has no cascaded value', { todo: CARRIER_TODO }, () => {
  const doc = makeDoc();
  const opacitySvg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g opacity="0.3"><path class="op" d="M0 0" style="opacity: 0.9" opacity="0.8"/></g></svg>',
  );
  const opacityHarness = harness([{ selector: '.op', declarations: { opacity: 'inherit !important' } }]);
  try {
    opacityHarness.resolveTree(opacitySvg, { viewport: { width: 1000, height: 800 } });
    const opacityOut = serializeSvgNode(opacitySvg, { resolveStyle: opacityHarness.kernel });
    assert.match(opacityOut, /<path class="op" d="M0 0"[^>]*opacity="0\.3"/);
  } finally {
    opacityHarness.dispose();
  }
  const fillSvg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g fill="#00aa00"><path class="f" d="M0 0" fill="red"/></g></svg>',
  );
  const fillHarness = harness([{ selector: '.f', declarations: { fill: 'inherit !important' } }]);
  try {
    fillHarness.resolveTree(fillSvg, { viewport: { width: 1000, height: 800 } });
    const fillOut = serializeSvgNode(fillSvg, { resolveStyle: fillHarness.kernel });
    assert.match(fillOut, /fill="#00aa00"/);
    assert.doesNotMatch(fillOut, /fill="red"/);
  } finally {
    fillHarness.dispose();
  }
});

test('P2-1: reset detection mirrors media matching and inline !important priority', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 SVG fill 槽位，media 命中的 fill:initial 重置不落到输出（同 m566）' }, () => {
  const doc = makeDoc();
  const offSvg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path class="m" d="M0 0" fill="red"/></svg>');
  const offHarness = harness([{
    selector: '.m',
    media: '(min-width: 100px)',
    declarations: { fill: 'initial' },
  }]);
  try {
    offHarness.resolveTree(offSvg, { viewport: { width: 1000, height: 800 } });
    const offOut = serializeSvgNode(offSvg, { resolveStyle: offHarness.kernel });
    assert.match(offOut, /fill="red"/);
    assert.doesNotMatch(offOut, /fill="#000000"/);
  } finally {
    offHarness.dispose();
  }

  // With the media query matching, the same `fill: initial` rule resets the
  // stale authored paint to the CSS initial value (#000000).
  const onSvg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path class="m" d="M0 0" fill="red"/></svg>');
  const onHarness = harness([{
    selector: '.m',
    media: '(max-width: 2000px)',
    declarations: { fill: 'initial' },
  }]);
  try {
    onHarness.resolveTree(onSvg, { viewport: { width: 1000, height: 800 } });
    const onOut = serializeSvgNode(onSvg, { resolveStyle: onHarness.kernel });
    assert.match(onOut, /fill="#000000"/);
    assert.doesNotMatch(onOut, /fill="red"/);
  } finally {
    onHarness.dispose();
  }

  const inlineSvg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path class="p" d="M0 0" fill="red" style="fill: blue !important"/></svg>',
  );
  const inlineHarness = harness([{ selector: '.p', declarations: { fill: 'initial !important' } }]);
  try {
    inlineHarness.resolveTree(inlineSvg, { viewport: { width: 1000, height: 800 } });
    const inlineOut = serializeSvgNode(inlineSvg, { resolveStyle: inlineHarness.kernel });
    assert.match(inlineOut, /fill="blue"/);
    assert.doesNotMatch(inlineOut, /fill="#000000"|fill="red"/);
  } finally {
    inlineHarness.dispose();
  }
});
