// M926: boot's initial layout pass drives the raw engine with only
// getStyleRecord/measureTextRun. The layout feedback capturing wrapper
// (air-web-boot/layout.mjs attachAssembly) must forward the resolver-backed
// side-channel hooks (aspect-ratio / vertical-align / flex align-order /
// table style-span) into those direct calls, exactly like the assembly
// wrapper does on frame renders — otherwise computed no-slot properties
// are silently dropped on the boot path (Clash `.card aspect-ratio: 3/4`
// collapses to height 0 during init resize).
//
// Explicit per-call hooks always win; engines without a resolver stay on
// the legacy byte-identical path.
import '../air-layout/wasm-default.mjs';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { createLayoutFeedback } from '../../src/air-web-boot/layout.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const VP = { width: 400, height: 300 };

const priorInlineProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const inlineAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(inlineAdapter);
});
after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
});

function findByClass(node, cls) {
  if (!node || typeof node !== 'object') return null;
  try {
    if ((node.getAttribute?.('class') || '').split(/\s+/).includes(cls)) return node;
  } catch (_classError) {
    // Fall through to children.
  }
  for (const child of node.childNodes || []) {
    const found = findByClass(child, cls);
    if (found) return found;
  }
  return null;
}

function decls(selector, pairs, order = 0) {
  return {
    selector,
    declarations: pairs.map(([prop, value]) => ({ prop, value })),
    media: null,
    order,
  };
}

function bootLayout(html, rules, extraCtx = {}) {
  const bootDoc = buildDocumentFromHtml('<html><body></body></html>');
  const asmDoc = buildDocumentFromHtml(html);
  const resolver = createKernelTestHarness(rules);
  resolver.resolveTree(asmDoc.documentElement, { viewport: VP });
  const engine = createLayoutEngine({
    measureTextRun: (input) => ({ width: Array.from(input.text).length * 10, height: 20 }),
  });
  const feedback = createLayoutFeedback({
    doc: bootDoc,
    getViewport: () => ({ ...VP, dpr: 1 }),
  });
  feedback.attach();
  feedback.attachAssembly({
    doc: asmDoc,
    layoutEngine: engine,
    styleResolver: createStyleKernelResolverView(resolver.kernel),
  });
  try {
    // Boot initial-layout shape: only getStyleRecord (+ engine measure).
    const res = engine.layoutTree(asmDoc.documentElement, {
      viewport: VP,
      getStyleRecord: (node) => resolver.resolveNode(node, { viewport: VP }),
      ...extraCtx,
    });
    return { res, asmDoc, resolver, feedback, engine };
  } finally {
    feedback.detach();
  }
}

test('M926 boot wrapper forwards computed aspect-ratio into the direct engine pass', () => {
  const { res, asmDoc } = bootLayout('<html><body><div class="card"></div></body></html>', [
    decls('.card', [['width', '60px'], ['aspect-ratio', '3 / 4']]),
  ]);
  const card = findByClass(asmDoc.documentElement, 'card');
  const box = res.nodes.get(card);
  assert.ok(box, 'card box exists');
  assert.equal(box.w, 60);
  assert.equal(box.h, 80, 'height = width * 4/3 via the forwarded hook');
});

test('M926 boot wrapper forwards computed vertical-align and flex order into the direct engine pass', () => {
  const va = bootLayout('<html><body><div class="wrap">hi<span class="ib"></span></div></body></html>', [
    decls('.wrap', [['width', '800px']]),
    decls('.ib', [['display', 'inline-block'], ['width', '30px'], ['height', '10px'], ['vertical-align', 'baseline']], 1),
  ]);
  const ib = findByClass(va.asmDoc.documentElement, 'ib');
  // M739 (f1a8cf47, inline.rs effective_entry_line_metrics): the style kernel
  // resolves `line-height: normal` at 16px font-size to px 19.2 (= 16 * 1.2), so
  // container strut_fallback(19.2, 16) gives strut_ascent = (19.2 - 16)/2 + 0.8*16
  // = 14.4. measureTextRun height 20 gives entry normalLineHeight/lineBoxHeight
  // = 20 and lineAscent = (20 - 16)/2 + 12.8 = 14.8; pre-M739 entry lineAscent
  // 14.8 overrode the strut (baseline 14.8 -> y = 4.8). M739 suppresses that
  // natural-only entry metric (|20 - 20| <= 0.01), so half-leading (19.2 - 20)/2
  // = -0.4 applies to base_ascent 14.8 -> item ascent 14.4 / descent 4.8 and
  // shared baseline = 14.4. Baseline alignment puts the 10px box bottom on the
  // shared baseline: y = 14.4 - 10 = 4.4.
  const lineBaseline = (19.2 - 16) / 2 + 16 * 0.8; // 14.4
  const boxHeight = 10;
  const baselineY = lineBaseline - boxHeight; // 4.4
  assert.ok(Math.abs(va.res.nodes.get(ib).y - baselineY) < 1e-3, `vertical-align baseline from the kernel style record on the boot path, got ${va.res.nodes.get(ib).y}`);

  // r1 P2 / M117: a declared length forwards verbatim and rides AIRS field 20;
  // the kernel applies VALIGN_RAISE (offset = shared_ascent - raise - item.ascent)
  // instead of mapping lengths to the baseline keyword. With M739 shared
  // baseline 14.4 and item.ascent = boxHeight 10, baseline-aligned y = 4.4;
  // 2em at 16px font-size raises 32px: y = 4.4 - 32 = -27.6.
  const len = bootLayout('<html><body><div class="wrap">hi<span class="ib"></span></div></body></html>', [
    decls('.wrap', [['width', '800px']]),
    decls('.ib', [['display', 'inline-block'], ['width', '30px'], ['height', '10px'], ['vertical-align', '2em']], 1),
  ]);
  const lenIb = findByClass(len.asmDoc.documentElement, 'ib');
  const raise = 2 * 16; // 2em = 32px
  assert.ok(Math.abs(len.res.nodes.get(lenIb).y - (baselineY - raise)) < 1e-3,
    `vertical-align: 2em CSS raise forwarded on the boot path, got ${len.res.nodes.get(lenIb).y}`);

  const fx = bootLayout('<html><body><div class="fx"><div class="a"></div><div class="b"></div></div></body></html>', [
    decls('.fx', [['display', 'flex'], ['width', '200px'], ['height', '100px']]),
    decls('.a', [['width', '40px'], ['height', '10px'], ['order', '2'], ['align-self', 'flex-end']], 1),
    decls('.b', [['width', '40px'], ['height', '10px'], ['order', '1'], ['align-self', 'flex-start']], 2),
  ]);
  const a = findByClass(fx.asmDoc.documentElement, 'a');
  const b = findByClass(fx.asmDoc.documentElement, 'b');
  assert.equal(fx.res.nodes.get(b).x, 0, 'order forwarded on the boot path');
  assert.equal(fx.res.nodes.get(a).x, 40);
  assert.equal(fx.res.nodes.get(a).y, 90, 'align-self forwarded on the boot path');
});

test('M926 boot wrapper: explicit per-call hook wins over the forwarded resolver hook', () => {
  const bootDoc = buildDocumentFromHtml('<html><body></body></html>');
  const asmDoc = buildDocumentFromHtml('<html><body><div class="card"></div></body></html>');
  const resolver = createKernelTestHarness([decls('.card', [['width', '60px'], ['aspect-ratio', '3 / 4']])]);
  resolver.resolveTree(asmDoc.documentElement, { viewport: VP });
  const seen = [];
  const fakeEngine = {
    layoutTree(rootNode, ctx) {
      seen.push(ctx);
      return { nodes: new Map() };
    },
  };
  const feedback = createLayoutFeedback({
    doc: bootDoc,
    getViewport: () => ({ ...VP, dpr: 1 }),
  });
  feedback.attach();
  feedback.attachAssembly({
    doc: asmDoc,
    layoutEngine: fakeEngine,
    styleResolver: createStyleKernelResolverView(resolver.kernel),
  });
  try {
    // The kernel StyleRecord v2 row carries the computed aspect ratio, so the
    // resolver-forwarded hook is installed when the caller supplies none.
    fakeEngine.layoutTree(asmDoc.documentElement, { viewport: VP });
    assert.equal(typeof seen[0].getAspectRatio, 'function', 'resolver aspect hook forwarded');
    assert.equal(seen[0].getAspectRatio(asmDoc.querySelector('.card')), '0.75', 'kernel row ratio 3/4');

    // Explicit per-call hook is preserved untouched (caller value wins).
    const explicit = () => '3 / 1';
    fakeEngine.layoutTree(asmDoc.documentElement, { viewport: VP, getAspectRatio: explicit });
    const secondCtx = seen[seen.length - 1];
    assert.equal(secondCtx.getAspectRatio, explicit, 'explicit per-call hook untouched');
  } finally {
    feedback.detach();
  }
});

test('M926 boot wrapper forwards assembly.layoutHooks when supplied directly', () => {
  const bootDoc = buildDocumentFromHtml('<html><body></body></html>');
  const asmDoc = buildDocumentFromHtml('<html><body><div class="card"></div></body></html>');
  const resolver = createKernelTestHarness([decls('.card', [['width', '60px'], ['aspect-ratio', '3 / 4']])]);
  resolver.resolveTree(asmDoc.documentElement, { viewport: VP });
  const seen = [];
  const fakeEngine = {
    layoutTree(rootNode, ctx) {
      seen.push(ctx);
      return { nodes: new Map() };
    },
  };
  const suppliedHooks = {
    getAspectRatio: (node, viewport) => {
      seen.push(['hook-viewport', viewport]);
      return '3 / 4';
    },
    getFlexOrder: () => 4,
  };
  const feedback = createLayoutFeedback({
    doc: bootDoc,
    getViewport: () => ({ ...VP, dpr: 1 }),
  });
  feedback.attach();
  feedback.attachAssembly({
    doc: asmDoc,
    layoutEngine: fakeEngine,
    layoutHooks: suppliedHooks,
  });
  try {
    fakeEngine.layoutTree(asmDoc.documentElement, { viewport: VP });
    assert.equal(typeof seen[0].getAspectRatio, 'function', 'aspect hook forwarded');
    assert.equal(typeof seen[0].getFlexOrder, 'function', 'flex hook forwarded');
    assert.equal(seen[0].getAspectRatio({}), '3 / 4');
    assert.deepEqual(seen[1], ['hook-viewport', VP], 'call viewport bound into the resolver hook');
    assert.equal(seen[0].getFlexOrder({}), 4);

    // Explicit per-call hook is preserved untouched.
    const explicit = () => '1 / 1';
    fakeEngine.layoutTree(asmDoc.documentElement, { viewport: VP, getAspectRatio: explicit });
    const secondCtx = seen[seen.length - 1];
    assert.equal(secondCtx.getAspectRatio, explicit, 'explicit per-call hook untouched');
  } finally {
    feedback.detach();
  }
});

test('M926 boot wrapper stays legacy without a resolver/hooks and never throws on hostile assemblies', () => {
  const bootDoc = buildDocumentFromHtml('<html><body></body></html>');
  const asmDoc = buildDocumentFromHtml('<html><body><div>x</div></body></html>');
  const contexts = [];
  const fakeEngine = {
    layoutTree(rootNode, ctx) {
      contexts.push(ctx);
      return { nodes: new Map() };
    },
  };
  const feedback = createLayoutFeedback({
    doc: bootDoc,
    getViewport: () => ({ ...VP, dpr: 1 }),
  });
  feedback.attach();
  feedback.attachAssembly({ doc: asmDoc, layoutEngine: fakeEngine });
  try {
    assert.doesNotThrow(() => fakeEngine.layoutTree(asmDoc.documentElement, { viewport: VP }));
    assert.equal(contexts[0].getAspectRatio, undefined, 'no resolver: no forwarded hooks (legacy path)');
    assert.equal(contexts[0].getVerticalAlign, undefined);
    assert.equal(contexts[0].getFlexStyle, undefined);

    assert.doesNotThrow(() => {
      feedback.attachAssembly(null);
      feedback.attachAssembly({ layoutEngine: null, styleResolver: { getAspectRatio() { throw new Error('boom'); } } });
      fakeEngine.layoutTree(asmDoc.documentElement, { viewport: VP });
    }, 'hostile assemblies fail safe');
  } finally {
    feedback.detach();
  }
});
