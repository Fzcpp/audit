// M926: wire the no-slot side-channel layout hooks (aspect-ratio,
// vertical-align, flex align-self/align-content/order) from the resolver's
// `effective` side record into air-layout, mirroring the M870 table chain.
//
// Chain pinned here, end to end:
//   CSS `aspect-ratio: 3 / 4` / `vertical-align: baseline` /
//   `align-self` / `align-content` / `order` (rule or inline style)
//     -> StyleResolver `effective` side record (no StyleRecord slot)
//     -> assembly hooks (layout-options.mjs: getAspectRatio /
//        getVerticalAlign / getFlexStyle / getAlignSelf / getAlignContent /
//        getFlexOrder)
//     -> buildLayoutCallContext (explicit caller hooks always win)
//     -> air-layout js engine boxes (height = width * 4/3, baseline dy,
//        flex-end cross offset, order swap, space-between lines)
//
// Engine-level forwarding already existed (M868); the assembly layer never
// supplied these hooks, so computed declarations were silently dropped.
// Resolver-less / accessor-less shapes keep the legacy hook surface
// (absent hooks, `undefined` answers) and every read fails safe.
import '../air-layout/wasm-default.mjs';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const priorInlineProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  ))),
  {},
);
const inlineAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
const valueCoreAdapter = createValueCoreAdapter({
  exports: coreInstance.exports,
  memory: coreInstance.exports.memory,
});
let priorValueProvider = null;

before(() => {
  priorValueProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => valueCoreAdapter);
  setInlineCoreAdapterProvider(inlineAdapter);
});

after(() => {
  setValueCoreAdapterProvider(priorValueProvider ?? null);
  setInlineCoreAdapterProvider(priorInlineProvider);
});

const VP = { width: 400, height: 300 };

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

function findByTag(node, tag) {
  if (!node || typeof node !== 'object') return null;
  if (node.tagName === tag) return node;
  for (const child of node.childNodes || []) {
    const found = findByTag(child, tag);
    if (found) return found;
  }
  return null;
}

function decls(list, order = 0) {
  return {
    selector: list.selector,
    declarations: list.declarations.map(([prop, value]) => ({ prop, value })),
    media: null,
    order,
  };
}

function setup(html, rules) {
  const doc = buildDocumentFromHtml(html);
  const resolver = createKernelTestHarness(rules);
  resolver.resolveTree(doc.documentElement, { viewport: VP });
  const view = createStyleKernelResolverView(resolver.kernel, { omit: ['resolveNode'] });
  const hooks = createResolverLayoutHooks(view, { viewport: VP });
  return { doc, resolver: view, hooks, harness: resolver };
}

function layoutWithHooks(doc, resolver, hooks, extraCtx = {}) {
  const engine = createLayoutEngine({
    measureTextRun: (input) => ({ width: Array.from(input.text).length * 10, height: 20 }),
  });
  const ctx = buildLayoutCallContext({
    viewport: VP,
    getStyleRecordV2: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
    getStyleRecordV2SideTables: () => resolver.getStyleRecordV2SideTables(),
    ...extraCtx,
  }, hooks, {}, VP);
  return engine.layoutTree(doc.documentElement, ctx);
}

// ---------------------------------------------------------------------------
// getAspectRatio: effective-record channel
// ---------------------------------------------------------------------------

test('M926 aspect-ratio hook reads the computed declaration from the effective record', () => {
  const { doc, hooks } = setup('<div class="card"></div><div class="plain"></div><div style="aspect-ratio: 16 / 9"></div>', [
    decls({ selector: '.card', declarations: [['width', '60px'], ['aspect-ratio', '3 / 4']] }),
  ]);
  const card = findByClass(doc.documentElement, 'card');
  const plain = findByClass(doc.documentElement, 'plain');
  const inline = findByTag(doc.documentElement, 'BODY').childNodes[2];
  assert.equal(typeof hooks.getAspectRatio, 'function');
  assert.equal(hooks.getAspectRatio(card, VP), '0.75', 'kernel ratio word 3/4 serializes as 0.75');
  assert.equal(hooks.getAspectRatio(inline, VP), String(Math.fround(16 / 9)), 'inline style declaration forwards too');
  assert.equal(hooks.getAspectRatio(plain, VP), undefined, 'undeclared yields no declaration');
  assert.equal(hooks.getAspectRatio(null, VP), undefined);
});

test('M926 aspect-ratio: explicit width 60 with aspect-ratio 3/4 lays out height 80 through the real engine', () => {
  const { doc, resolver, hooks } = setup('<div class="card"></div>', [
    decls({ selector: '.card', declarations: [['width', '60px'], ['aspect-ratio', '3 / 4']] }),
  ]);
  const card = findByClass(doc.documentElement, 'card');
  const res = layoutWithHooks(doc, resolver, hooks);
  const box = res.nodes.get(card);
  assert.ok(box, 'card box exists');
  assert.equal(box.w, 60);
  assert.equal(box.h, 80, 'height = width * 4/3');
});

test('M926 aspect-ratio drops CSS-wide/invalid values and never throws on hostile input', () => {
  const node = { nodeType: 1, tagName: 'DIV' };
  for (const [label, raw] of [
    ['initial', 'initial'],
    ['inherit', 'inherit'],
    ['unset', 'unset'],
    ['var()', 'var(--ar)'],
    ['calc()', 'calc(16 / 9)'],
    ['auto alone', 'auto'],
    ['empty', ''],
    ['number zero', 0],
    ['negative', -2],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['boolean', true],
  ]) {
    const hooks = createResolverLayoutHooks({
      _lookupSideEntry: () => ({ effective: new Map([['aspect-ratio', raw]]) }),
    }, { viewport: VP });
    assert.equal(hooks.getAspectRatio(node, VP), undefined, `${label} yields no declaration`);
  }

  const autoRatio = createResolverLayoutHooks({
    _lookupSideEntry: () => ({ effective: new Map([['aspect-ratio', 'auto && 16 / 9']]) }),
  }, { viewport: VP });
  assert.equal(autoRatio.getAspectRatio(node, VP), 'auto && 16 / 9', 'auto && ratio passes through for the engine parser');

  const numeric = createResolverLayoutHooks({
    _lookupSideEntry: () => ({ effective: new Map([['aspect-ratio', ' 2 ']]) }),
  }, { viewport: VP });
  assert.equal(numeric.getAspectRatio(node, VP), '2');

  const lookupBoom = new Error('boom-lookup');
  const throwingEntry = createResolverLayoutHooks({
    _lookupSideEntry() { throw lookupBoom; },
  }, { viewport: VP });
  assert.throws(
    () => throwingEntry.getAspectRatio(node, VP),
    (err) => err.code === 'AIR_ASSEMBLY_LAYOUT_WASM_FAILED' && err.cause === lookupBoom,
    'throwing lookup fails closed with typed cause',
  );

  const getterBoom = new Error('boom-effective-getter');
  const throwingGetter = createResolverLayoutHooks({
    _lookupSideEntry: () => Object.defineProperty({}, 'effective', {
      get() { throw getterBoom; },
    }),
  }, { viewport: VP });
  assert.throws(
    () => throwingGetter.getAspectRatio(node, VP),
    (err) => err.code === 'AIR_ASSEMBLY_LAYOUT_WASM_FAILED' && err.cause === getterBoom,
    'throwing effective getter fails closed with typed cause',
  );
});

test('M926 aspect-ratio: purpose-built resolver accessor wins; throwing accessor fails closed without side fallback', () => {
  const node = { nodeType: 1, tagName: 'DIV' };
  const sideEntry = { effective: new Map([['aspect-ratio', '3 / 4']]) };
  const accessorWins = createResolverLayoutHooks({
    _lookupSideEntry: () => sideEntry,
    getAspectRatio: (n, options) => {
      assert.equal(options.viewport, VP);
      return '16 / 9';
    },
  }, { viewport: VP });
  assert.equal(accessorWins.getAspectRatio(node, VP), '16 / 9');

  const boom = new Error('boom-accessor');
  let sideCalls = 0;
  const throwing = createResolverLayoutHooks({
    _lookupSideEntry: () => { sideCalls += 1; return sideEntry; },
    getAspectRatio() { throw boom; },
  }, { viewport: VP });
  assert.throws(
    () => throwing.getAspectRatio(node, VP),
    (err) => err.code === 'AIR_ASSEMBLY_LAYOUT_WASM_FAILED' && err.cause === boom,
    'throwing accessor fails closed instead of falling back to side record',
  );
  assert.equal(sideCalls, 0, 'side-record fallback path is never invoked');

  const objectForm = createResolverLayoutHooks({
    getAspectRatio: () => ({ width: 3, height: 4 }),
  }, { viewport: VP });
  assert.deepEqual(objectForm.getAspectRatio(node, VP), { width: 3, height: 4 });

  const legacy = createResolverLayoutHooks({}, {});
  assert.equal(legacy.getAspectRatio, undefined, 'resolver without either channel keeps the legacy hook shape');
});

// ---------------------------------------------------------------------------
// getVerticalAlign: effective-record channel
// ---------------------------------------------------------------------------

test('M926 vertical-align hook forwards keywords and lengths/percentages, drops non-keywords', () => {
  const { doc, hooks } = setup(
    '<div><span class="vb">a</span><span class="vt">b</span><span style="vertical-align: MIDDLE">c</span><span>d</span></div>',
    [
      decls({ selector: '.vb', declarations: [['vertical-align', 'baseline']] }),
      decls({ selector: '.vt', declarations: [['vertical-align', 'text-top']] }),
    ],
  );
  const vb = findByClass(doc.documentElement, 'vb');
  const vt = findByClass(doc.documentElement, 'vt');
  const spans = [];
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (n.tagName === 'SPAN') spans.push(n);
    for (const c of n.childNodes || []) walk(c);
  }(doc.documentElement));
  assert.equal(typeof hooks.getVerticalAlign, 'function');
  assert.equal(hooks.getVerticalAlign(vb, VP), 'baseline');
  assert.equal(hooks.getVerticalAlign(vt, VP), 'text-top');
  assert.equal(hooks.getVerticalAlign(spans[2], VP), 'middle', 'keywords normalize to lowercase');
  assert.equal(hooks.getVerticalAlign(spans[3], VP), undefined, 'undeclared yields no declaration');
  assert.equal(hooks.getVerticalAlign(null, VP), undefined);

  const node = { nodeType: 1, tagName: 'SPAN' };
  for (const raw of ['inherit', 'var(--va)', 'banana', '']) {
    const hostile = createResolverLayoutHooks({
      _lookupSideEntry: () => ({ effective: new Map([['vertical-align', raw]]) }),
    }, { viewport: VP });
    assert.equal(hostile.getVerticalAlign(node, VP), undefined, `${JSON.stringify(raw)} yields no declaration`);
  }
  // Length/percentage declarations forward verbatim so the engine's
  // normalizeVerticalAlignValue maps them to baseline (a declared length
  // must not collapse to the undeclared zero-offset top alignment).
  for (const raw of ['2em', '10%', '-3px', '0', '0.5rem']) {
    const lengthForm = createResolverLayoutHooks({
      _lookupSideEntry: () => ({ effective: new Map([['vertical-align', raw]]) }),
    }, { viewport: VP });
    assert.equal(lengthForm.getVerticalAlign(node, VP), raw, `${JSON.stringify(raw)} forwards verbatim`);
  }
});

test('M926 vertical-align baseline reaches js-layout: inline-block aligns its bottom to the line baseline', () => {
  const { doc, resolver, hooks } = setup('<div class="wrap">hi<span class="ib"></span></div>', [
    decls({ selector: '.wrap', declarations: [['width', '800px']] }),
    decls({
      selector: '.ib',
      declarations: [['display', 'inline-block'], ['width', '30px'], ['height', '10px'], ['vertical-align', 'baseline']],
    }, 1),
  ]);
  const ib = findByClass(doc.documentElement, 'ib');
  const res = layoutWithHooks(doc, resolver, hooks);
  const box = res.nodes.get(ib);
  assert.ok(box, 'inline-block box exists');
  assert.equal(box.h, 10);
  // M739 (f1a8cf47, inline.rs effective_entry_line_metrics): the style kernel
  // resolves `line-height: normal` at font-size 16px to px 19.2 (= 16 * 1.2,
  // cascade.rs), so the container strut is explicit and strut_fallback(19.2, 16)
  // gives strut_ascent = (19.2 - 16)/2 + 0.8*16 = 14.4. measureTextRun returns
  // height 20, so buildTextRunInput sets normalLineHeight = lineBoxHeight = 20,
  // input.ascent = (20 - 16)/2 + 12.8 = 14.8, lineAscent = 14.8. Pre-M739 that
  // entry lineAscent=14.8 overrode the strut (shared baseline 14.8 -> y = 4.8).
  // M739 zeroes entry line metrics when line_box_height equals natural
  // (|20 - 20| <= 0.01), so inline_text_item applies CSS 2.1 §10.8.1 half-leading
  // on strut 19.2 with base_ascent = strut_ascent 14.8: half = (19.2 - 20)/2 = -0.4,
  // text item ascent = 14.8 - 0.4 = 14.4, descent = (20 - 14.8) - 0.4 = 4.8.
  // Shared line baseline = max(strut_ascent 14.4, item_ascent 14.4) = 14.4, and
  // baseline alignment puts the 10px box bottom on it: y = 14.4 - 10 = 4.4.
  const lineBaseline = (19.2 - 16) / 2 + 16 * 0.8; // 1.6 + 12.8 = 14.4
  const boxHeight = 10;
  const expectedBaselineY = lineBaseline - boxHeight; // 14.4 - 10 = 4.4
  assert.ok(Math.abs(box.y - expectedBaselineY) < 1e-3,
    `explicit baseline: y = line baseline(${lineBaseline}) - boxHeight(${boxHeight}), got ${box.y}`);
});

test('M926 vertical-align length declaration reaches js-layout as an AIRS numeric side slot (M117 review r1 P2)', () => {
  const { doc, resolver, hooks } = setup('<div class="wrap">hi<span class="ib"></span></div>', [
    decls({ selector: '.wrap', declarations: [['width', '800px']] }),
    decls({
      selector: '.ib',
      declarations: [['display', 'inline-block'], ['width', '30px'], ['height', '10px'], ['vertical-align', '2em']],
    }, 1),
  ]);
  const ib = findByClass(doc.documentElement, 'ib');
  assert.equal(hooks.getVerticalAlign(ib, VP), '2em', 'declared length forwards verbatim instead of dropping');
  const res = layoutWithHooks(doc, resolver, hooks);
  const box = res.nodes.get(ib);
  assert.ok(box, 'inline-block box exists');
  assert.equal(box.h, 10);
  // M117: numeric vertical-align rides AIRS field 20 and the kernel resolves
  // the CSS raise (VALIGN_RAISE: offset = shared_ascent - raise - item.ascent).
  // M739 shared baseline = 14.4 (derived in the baseline case above) and the
  // 10px box has item.ascent = 10, so baseline-aligned y = 14.4 - 10 = 4.4;
  // 2em at 16px font-size raises 32px: y = 4.4 - 32 = -27.6.
  const baselineY = ((19.2 - 16) / 2 + 16 * 0.8) - box.h; // 14.4 - 10 = 4.4
  const raise = 2 * 16; // 2em = 32px
  const expectedRaiseY = baselineY - raise; // 4.4 - 32 = -27.6
  assert.ok(Math.abs(box.y - expectedRaiseY) < 1e-3,
    `2em vertical-align applies the CSS raise: y = baseline(${baselineY}) - raise(${raise}), got ${box.y}`);
});

// ---------------------------------------------------------------------------
// Flex bypasses: getFlexStyle / getAlignSelf / getAlignContent / getFlexOrder
// ---------------------------------------------------------------------------

test('M926 flex hooks read align-self / align-content / order from the effective record', () => {
  const { doc, hooks } = setup('<div class="fx"><div class="a"></div><div class="b"></div></div>', [
    decls({ selector: '.fx', declarations: [['display', 'flex'], ['align-content', 'space-between']] }),
    decls({ selector: '.a', declarations: [['align-self', 'flex-end'], ['order', '2']] }, 1),
    decls({ selector: '.b', declarations: [['align-self', 'center'], ['order', '-1']] }, 2),
  ]);
  const fx = findByClass(doc.documentElement, 'fx');
  const a = findByClass(doc.documentElement, 'a');
  const b = findByClass(doc.documentElement, 'b');
  assert.equal(typeof hooks.getFlexStyle, 'function');
  assert.equal(typeof hooks.getAlignSelf, 'function');
  assert.equal(typeof hooks.getAlignContent, 'function');
  assert.equal(typeof hooks.getFlexOrder, 'function');
  assert.deepEqual(hooks.getFlexStyle(a, VP), { alignSelf: 'flex-end', order: 2 });
  assert.equal(hooks.getFlexStyle(fx, VP)?.alignContent, 'space-between');
  assert.equal(hooks.getAlignSelf(b, VP), 'center');
  assert.equal(hooks.getAlignContent(fx, VP), 'space-between');
  assert.equal(hooks.getFlexOrder(a, VP), 2);
  assert.equal(hooks.getFlexOrder(b, VP), -1);
  assert.equal(hooks.getAlignSelf(fx, VP), undefined, 'container has no align-self declaration');
  assert.equal(hooks.getAlignContent(a, VP), undefined, 'item has no align-content declaration');
  assert.equal(hooks.getFlexStyle(null, VP), undefined);
});

test('M926 flex order + align-self reach js-layout: order swaps main axis, align-self offsets the cross axis', () => {
  const { doc, resolver, hooks } = setup('<div class="fx"><div class="a"></div><div class="b"></div></div>', [
    decls({ selector: '.fx', declarations: [['display', 'flex'], ['width', '200px'], ['height', '100px']] }),
    decls({ selector: '.a', declarations: [['width', '40px'], ['height', '10px'], ['order', '2'], ['align-self', 'flex-end']] }, 1),
    decls({ selector: '.b', declarations: [['width', '40px'], ['height', '10px'], ['order', '1'], ['align-self', 'flex-start']] }, 2),
  ]);
  const a = findByClass(doc.documentElement, 'a');
  const b = findByClass(doc.documentElement, 'b');
  const res = layoutWithHooks(doc, resolver, hooks);
  assert.equal(res.nodes.get(b).x, 0, 'order 1 lays out first');
  assert.equal(res.nodes.get(a).x, 40, 'order 2 lays out second');
  assert.equal(res.nodes.get(a).y, 90, 'align-self flex-end pins to the cross-end (100 - 10)');
  assert.equal(res.nodes.get(b).y, 0, 'align-self flex-start pins to the cross-start');
});

test('M926 align-content space-between reaches js-layout: wrapped lines spread to the container ends', () => {
  const { doc, resolver, hooks } = setup('<div class="fx"><div class="it"></div><div class="it"></div></div>', [
    decls({
      selector: '.fx',
      declarations: [['display', 'flex'], ['flex-wrap', 'wrap'], ['width', '100px'], ['height', '100px'], ['align-content', 'space-between']],
    }),
    decls({ selector: '.it', declarations: [['width', '60px'], ['height', '10px']] }, 1),
  ]);
  const items = [];
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if ((n.getAttribute?.('class') || '') === 'it') items.push(n);
    for (const c of n.childNodes || []) walk(c);
  }(doc.documentElement));
  assert.equal(items.length, 2);
  const res = layoutWithHooks(doc, resolver, hooks);
  assert.equal(res.nodes.get(items[0]).y, 0);
  assert.equal(res.nodes.get(items[1]).y, 90, 'second wrapped line pinned to the cross-end');
});

test('M926 flex hooks drop auto/CSS-wide/invalid values and fail closed on throwing lookups', () => {
  const node = { nodeType: 1, tagName: 'DIV' };
  const withEffective = (map) => createResolverLayoutHooks({
    _lookupSideEntry: () => ({ effective: map }),
  }, { viewport: VP });

  assert.equal(withEffective(new Map([['align-self', 'auto']])).getAlignSelf(node, VP), undefined);
  assert.equal(withEffective(new Map([['align-self', 'inherit']])).getAlignSelf(node, VP), undefined);
  assert.equal(withEffective(new Map([['align-self', 'banana']])).getAlignSelf(node, VP), undefined);
  assert.equal(withEffective(new Map([['align-content', 'baseline']])).getAlignContent(node, VP), undefined);
  assert.equal(withEffective(new Map([['order', 'banana']])).getFlexOrder(node, VP), undefined);
  assert.equal(withEffective(new Map([['order', '2.9']])).getFlexOrder(node, VP), 2);
  assert.deepEqual(
    withEffective(new Map([['align-self', 'first baseline']])).getFlexStyle(node, VP),
    { alignSelf: 'baseline' },
    'two-word baseline forms collapse like the engine keyword',
  );

  const boom = new Error('boom-lookup');
  const throwing = createResolverLayoutHooks({
    _lookupSideEntry() { throw boom; },
  }, { viewport: VP });
  for (const fn of ['getFlexStyle', 'getAlignSelf', 'getAlignContent', 'getFlexOrder']) {
    assert.throws(
      () => throwing[fn](node, VP),
      (err) => err.code === 'AIR_ASSEMBLY_LAYOUT_WASM_FAILED' && err.cause === boom,
      `${fn} fails closed`,
    );
  }
});

test('M926 resolver flex accessors win per field; side record fills the rest', () => {
  const node = { nodeType: 1, tagName: 'DIV' };
  const sideEntry = { effective: new Map([['align-self', 'flex-end'], ['order', '3']]) };
  const accessorWins = createResolverLayoutHooks({
    _lookupSideEntry: () => sideEntry,
    getFlexStyle: () => ({ alignSelf: 'center' }),
    getAlignSelf: () => 'stretch',
    getFlexOrder: () => 7,
  }, { viewport: VP });
  assert.deepEqual(
    accessorWins.getFlexStyle(node, VP),
    { alignSelf: 'center', order: 3 },
    'getFlexStyle accessor wins its field; side record fills order',
  );
  assert.equal(accessorWins.getAlignSelf(node, VP), 'stretch');
  assert.equal(accessorWins.getFlexOrder(node, VP), 7);

  const boom = new Error('boom-flex-accessor');
  let sideCalls = 0;
  const throwing = createResolverLayoutHooks({
    _lookupSideEntry: () => { sideCalls += 1; return sideEntry; },
    getFlexStyle() { throw boom; },
    getAlignSelf() { throw boom; },
    getFlexOrder() { throw boom; },
    getAlignContent() { throw boom; },
  }, { viewport: VP });
  for (const fn of ['getFlexStyle', 'getAlignSelf', 'getFlexOrder', 'getAlignContent']) {
    assert.throws(
      () => throwing[fn](node, VP),
      (err) => err.code === 'AIR_ASSEMBLY_LAYOUT_WASM_FAILED' && err.cause === boom,
      `${fn} throwing accessor fails closed`,
    );
  }
  assert.equal(sideCalls, 0, 'side-record fallback is never consulted after accessor failure');

  const legacy = createResolverLayoutHooks({}, {});
  assert.equal(legacy.getFlexStyle, undefined, 'legacy resolver keeps the legacy hook shape');
  assert.equal(legacy.getAlignSelf, undefined);
  assert.equal(legacy.getAlignContent, undefined);
  assert.equal(legacy.getFlexOrder, undefined);
  assert.equal(legacy.getVerticalAlign, undefined);
});

// ---------------------------------------------------------------------------
// buildLayoutCallContext: caller-wins injection + never-throws without resolver
// ---------------------------------------------------------------------------

test('M926 buildLayoutCallContext injects bypass hooks only without explicit caller hooks', () => {
  const hookFns = {
    getAspectRatio: () => '3 / 4',
    getVerticalAlign: () => 'baseline',
    getFlexStyle: () => ({ order: 1 }),
    getAlignSelf: () => 'center',
    getAlignContent: () => 'space-between',
    getFlexOrder: () => 1,
  };
  const injected = buildLayoutCallContext({ viewport: VP }, hookFns, {}, VP);
  for (const name of Object.keys(hookFns)) {
    assert.equal(typeof injected[name], 'function', `${name} injected`);
  }
  assert.equal(injected.getAspectRatio({}), '3 / 4');
  assert.equal(injected.getFlexOrder({}), 1);

  const withUser = buildLayoutCallContext({ viewport: VP }, hookFns, {
    getAspectRatio: () => '16 / 9',
    getVerticalAlign: () => 'top',
    getFlexStyle: () => ({ order: 9 }),
    getAlignSelf: () => 'stretch',
    getAlignContent: () => 'center',
    getFlexOrder: () => 9,
  }, VP);
  for (const name of Object.keys(hookFns)) {
    assert.equal(withUser[name], undefined, `user layoutOptions.${name} wins`);
  }

  const callAspect = () => '1 / 1';
  const callVert = () => 'middle';
  const callStyle = () => ({ order: 5 });
  const callSelf = () => 'flex-end';
  const callContent = () => 'center';
  const callOrder = () => 5;
  const withCall = buildLayoutCallContext({
    viewport: VP,
    getAspectRatio: callAspect,
    getVerticalAlign: callVert,
    getFlexStyle: callStyle,
    getAlignSelf: callSelf,
    getAlignContent: callContent,
    getFlexOrder: callOrder,
  }, hookFns, {}, VP);
  assert.equal(withCall.getAspectRatio, callAspect, 'per-call getAspectRatio wins');
  assert.equal(withCall.getVerticalAlign, callVert, 'per-call getVerticalAlign wins');
  assert.equal(withCall.getFlexStyle, callStyle, 'per-call getFlexStyle wins');
  assert.equal(withCall.getAlignSelf, callSelf, 'per-call getAlignSelf wins');
  assert.equal(withCall.getAlignContent, callContent, 'per-call getAlignContent wins');
  assert.equal(withCall.getFlexOrder, callOrder, 'per-call getFlexOrder wins');
});

test('M926 explicit caller getAspectRatio wins over the resolver declaration in laid-out boxes', () => {
  const { doc, resolver, hooks } = setup('<div class="card"></div>', [
    decls({ selector: '.card', declarations: [['width', '60px'], ['aspect-ratio', '3 / 4']] }),
  ]);
  const card = findByClass(doc.documentElement, 'card');
  const res = layoutWithHooks(doc, resolver, hooks, { getAspectRatio: () => '3 / 1' });
  assert.equal(res.nodes.get(card).h, 20, 'caller ratio 3/1 overrides the computed 3/4 (60 * 1/3)');
});

test('M926 caller getAspectRatio fills boxes whose computed record carries no ratio', () => {
  const { doc, resolver, hooks } = setup('<div class="card"></div>', [
    decls({ selector: '.card', declarations: [['width', '60px']] }),
  ]);
  const card = findByClass(doc.documentElement, 'card');
  const res = layoutWithHooks(doc, resolver, hooks, { getAspectRatio: () => '3 / 1' });
  assert.equal(res.nodes.get(card).h, 20, 'caller ratio 3/1 applies when the record carries no ratio (60 * 1/3)');
});

test('M926 selective caller getAspectRatio hook leaves resolver ratios intact for nodes it does not answer for', () => {
  const { doc, resolver, hooks } = setup('<div class="card"></div><div class="other"></div>', [
    decls({ selector: '.card', declarations: [['width', '60px'], ['aspect-ratio', '3 / 4']] }),
    decls({ selector: '.other', declarations: [['width', '60px'], ['aspect-ratio', '1 / 2']] }, 1),
  ]);
  const card = findByClass(doc.documentElement, 'card');
  const other = findByClass(doc.documentElement, 'other');
  const res = layoutWithHooks(doc, resolver, hooks, {
    getAspectRatio: (node) => (findByClass(node, 'card') ? '3 / 1' : undefined),
  });
  assert.equal(res.nodes.get(card).h, 20, 'hook answer 3/1 overrides the resolver 3/4 (60 * 1/3)');
  assert.equal(res.nodes.get(other).h, 120, 'hook returning undefined keeps the resolver 1/2 ratio (60 * 2)');
});

test('M926 absent resolvers/side tables stay undefined while throwing resolvers/effective maps fail closed', () => {
  for (const resolver of [
    null,
    undefined,
    {},
    { _lookupSideEntry: () => null },
    { _lookupSideEntry: () => ({}) },
    { _lookupSideEntry: () => ({ effective: null }) },
    { _lookupSideEntry: () => ({ effective: new Map() }) },
  ]) {
    const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
    const node = { nodeType: 1, tagName: 'DIV' };
    assert.doesNotThrow(() => {
      hooks.getAspectRatio?.(node, VP);
      hooks.getVerticalAlign?.(node, VP);
      hooks.getFlexStyle?.(node, VP);
      hooks.getAlignSelf?.(node, VP);
      hooks.getAlignContent?.(node, VP);
      hooks.getFlexOrder?.(node, VP);
    }, `resolver ${typeof resolver} absence path stays non-throwing`);
    if (typeof hooks.getAspectRatio === 'function') {
      assert.equal(hooks.getAspectRatio(node, VP), undefined);
    }
  }

  const boom = new Error('boom');
  for (const resolver of [
    { _lookupSideEntry: () => ({ effective: { get() { throw boom; } } }) },
    { resolveNode: () => { throw boom; }, _lookupSideEntry: () => null },
  ]) {
    const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
    const node = { nodeType: 1, tagName: 'DIV' };
    for (const fn of ['getAspectRatio', 'getVerticalAlign', 'getFlexStyle', 'getAlignSelf', 'getAlignContent', 'getFlexOrder']) {
      assert.throws(
        () => hooks[fn](node, VP),
        (err) => err.code === 'AIR_ASSEMBLY_LAYOUT_WASM_FAILED' && err.cause === boom,
        `${fn} must fail closed on thrown fault`,
      );
    }
  }

  const bare = createResolverLayoutHooks(null, {});
  assert.equal(bare.getAspectRatio, undefined, 'null resolver exposes no bypass hooks');
  assert.equal(bare.getVerticalAlign, undefined);
  assert.equal(bare.getFlexStyle, undefined);
  assert.equal(bare.getAlignSelf, undefined);
  assert.equal(bare.getAlignContent, undefined);
  assert.equal(bare.getFlexOrder, undefined);
});

test('M926 hooks resolve lazily through resolveNode when the side entry is missing', () => {
  const node = { nodeType: 1, tagName: 'DIV' };
  let resolvedWith = null;
  let entryVisible = false;
  const entry = { effective: new Map([['aspect-ratio', '4 / 3'], ['vertical-align', 'middle'], ['order', '2']]) };
  const resolver = {
    _lookupSideEntry: () => (entryVisible ? entry : null),
    resolveNode: (n, options) => {
      resolvedWith = options;
      entryVisible = true;
      return null;
    },
  };
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  assert.equal(hooks.getAspectRatio(node, VP), '4 / 3');
  assert.equal(resolvedWith.viewport, VP);
  assert.equal(hooks.getVerticalAlign(node, VP), 'middle');
  assert.equal(hooks.getFlexOrder(node, VP), 2);
});

test('M926 table hooks still pass through alongside the new bypass hooks (M870 guard)', () => {
  const doc = buildDocumentFromHtml('<table style="table-layout: fixed"><tr><td colspan="2">x</td></tr></table>');
  const resolver = createKernelTestHarness([]);
  try {
    resolver.resolveTree(doc.documentElement, { viewport: VP });
    const view = createStyleKernelResolverView(resolver.kernel, { omit: ['resolveNode'] });
    const hooks = createResolverLayoutHooks(view, { viewport: VP });
    assert.equal(typeof hooks.getTableStyle, 'function');
    assert.deepEqual(hooks.getTableStyle(findByTag(doc.documentElement, 'TABLE'), VP), {
      tableLayout: 'fixed',
      borderCollapse: 'separate',
      borderSpacing: '0px',
      captionSide: 'top',
      emptyCells: 'show',
    });
    // The kernel resolver view omits the host-DOM getTableSpan member (colspan/
    // rowspan is DOM data, not a style-kernel output), so the hook stays absent.
    assert.equal(hooks.getTableSpan, undefined, 'kernel view exposes no host-DOM span hook');
    const ctx = buildLayoutCallContext({ viewport: VP }, hooks, {}, VP);
    assert.equal(typeof ctx.getTableStyle, 'function');
    assert.equal(ctx.getTableSpan, undefined);
  } finally {
    resolver.dispose();
  }
});
