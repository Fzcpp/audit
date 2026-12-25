import test from 'node:test';
import assert from 'node:assert/strict';

import { createFragmentPipeline } from '../../src/fragment-pipeline/pipeline.mjs';
import { classifyFragmentUpdate } from '../../src/reconcile-ir/slot-fragment-bridge.mjs';
import { parseHtml, parseTemplate, tokenizeHtml } from '../../src/reconcile/skeleton.mjs';
import { FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';
import { createTestDom, assertDomMatchesHtml } from './helpers.mjs';

// Exact CROWN_SVG + setCrowns markup captured by the read-only M0b clash trace
// (seq 340 div#enemy-crowns, seq 341 div#player-crowns, stack `at setCrowns`).
const CROWN_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 18.6 4.3 7.6l4.5 3.7L12 4.3l3.2 7 4.5-3.7L21 18.6H3Z"/><path d="M5.2 20.2h13.6v1.5H5.2z"/></svg>';
const crownHtml = (count) => [0, 1, 2]
  .map((i) => `<span class="crown${i < count ? ' filled' : ''}">${CROWN_SVG}</span>`)
  .join('');
const svgFreeTwinHtml = (count) => [0, 1, 2]
  .map((i) => `<span class="crown${i < count ? ' filled' : ''}"><b><i data-v="${i}">x</i></b></span>`)
  .join('');

test('M216: clash setCrowns SVG markup is deliberately classified as complex-skeleton L3 (classifier + template policy)', () => {
  const first = classifyFragmentUpdate({ oldHtml: '', newHtml: crownHtml(2), knownTemplates: [] });
  assert.equal(first.action, 'fallback-l3');
  assert.equal(first.reason, 'unsupported-complex-skeleton');
  assert.equal(first.reasonCode, FALLBACK_REASON_CODES.BRIDGE_REJECT);
  assert.equal(first.tier, 3);
  assert.equal(first.tagShapeKey, 'root(span(svg(path(),path())),span(svg(path(),path())),span(svg(path(),path())))');

  const next = classifyFragmentUpdate({ oldHtml: crownHtml(2), newHtml: crownHtml(1), knownTemplates: [] });
  assert.equal(next.action, 'fallback-l3');
  assert.equal(next.reason, 'unregistered-complex-skeleton');

  const tpl = parseTemplate('<span class="${c}"><svg viewBox="${v}" aria-hidden="${a}"><path d="${d}"></path><path d="${d2}"></path></svg></span>');
  assert.equal(tpl.fastEligible, false);
  assert.equal(tpl.ineligibleReason, 'svg-subtree');

  // parseHtml normalizes SVG attribute case (viewBox -> viewbox); only the raw tokenizer keeps
  // the source case required by real SVG DOM. The adapter has no SVG namespace createElementNS
  // interface, so building this subtree through generic slot/template ops cannot reproduce the
  // browser's foreign-content DOM that native innerHTML (L3) produces.
  const parsedSvg = parseHtml(CROWN_SVG).children[0];
  assert.equal(parsedSvg.tag, 'svg');
  assert.equal(Object.prototype.hasOwnProperty.call(parsedSvg.attrs, 'viewbox'), true);
  assert.equal(Object.prototype.hasOwnProperty.call(parsedSvg.attrs, 'viewBox'), false);
  const openTokens = tokenizeHtml(CROWN_SVG, { interpolate: false, flags: {} }).filter((t) => t.type === 'open');
  assert.equal(openTokens[0].attrs.some((a) => a.name === 'viewBox' && a.nameLower === 'viewbox'), true);
});

test('M216: crowns write from empty root stays honest L3 while a non-SVG structural twin still bridge-adapts to keyed-reconcile', () => {
  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom, allowBridgeKeyedAdaptation: true });

  const crownsRoot = dom.createElement('div');
  pipe.registerFragmentHost('crowns', { rootNode: crownsRoot, htmlInitial: '' });
  const d1 = pipe.writeHtml('crowns', crownHtml(2));
  assert.equal(d1.route, 'l3');
  assert.deepEqual(d1.reasons, ['unsupported-complex-skeleton']);
  assert.equal(d1.reasonCode, FALLBACK_REASON_CODES.BRIDGE_REJECT);
  assert.equal(d1.pinnedWrite, false);
  assert.equal(d1.innerHtmlFullWrite, true);
  assert.equal(d1.domWriteCount, 1);
  assert.deepEqual(d1.slotDetails, []);
  assertDomMatchesHtml(dom, crownsRoot, crownHtml(2));

  let st = pipe.getHostStats('crowns');
  assert.equal(st.l3FallbackCount, 1);
  assert.equal(st.keyedReconcileCount, 0);
  assert.equal(st.slotPatchL1Count + st.slotPatchL2TextCount + st.slotPatchAttrCount, 0);
  assert.equal(st.planReconcileCalls, 0);
  assert.equal(st.innerHtmlFullWrites, 1);
  assert.equal(st.htmlParseCalls, 1, 'only the pipeline-explicit L3 snapshot parse runs');
  assert.equal(st.ledgerBalanced, true);

  const d2 = pipe.writeHtml('crowns', crownHtml(2));
  assert.equal(d2.route, 'noop');
  assert.equal(d2.noop, true);
  const d3 = pipe.writeHtml('crowns', crownHtml(1));
  assert.equal(d3.route, 'l3');
  assert.deepEqual(d3.reasons, ['unregistered-complex-skeleton']);
  assert.equal(pipe.getHostStats('crowns').l3FallbackCount, 2);
  assertDomMatchesHtml(dom, crownsRoot, crownHtml(1));

  const twinRoot = dom.createElement('div');
  pipe.registerFragmentHost('twin', { rootNode: twinRoot, htmlInitial: '' });
  const twin = pipe.writeHtml('twin', svgFreeTwinHtml(2));
  assert.equal(twin.route, 'keyed-reconcile');
  assert.equal(twin.reasons.includes('bridge-adapted-slot-template'), true);
  const ts = pipe.getHostStats('twin');
  assert.equal(ts.keyedReconcileCount, 1);
  assert.equal(ts.l3FallbackCount, 0);
  assert.equal(ts.innerHtmlFullWrites, 0);
  assert.equal(ts.planReconcileCalls >= 1, true);
  assert.equal(ts.ledgerBalanced, true);
  assertDomMatchesHtml(dom, twinRoot, svgFreeTwinHtml(2));
});

test('M216: SVG complex-skeleton L3 cannot be bypassed by bridge adaptation flags or known templates', () => {
  const variants = [
    ['pipeline allowBridgeKeyedAdaptation', { allowBridgeKeyedAdaptation: true }, {}, {}],
    ['host allowBridgeKeyedAdaptation', {}, { allowBridgeKeyedAdaptation: true }, {}],
    ['writeOptions allowBridgeKeyedAdaptation true', {}, {}, { allowBridgeKeyedAdaptation: true }],
    ['writeOptions false with pipeline flag', { allowBridgeKeyedAdaptation: true }, {}, { allowBridgeKeyedAdaptation: false }],
    ['knownTemplates svg via classifyArgs', {}, {}, { classifyArgs: { knownTemplates: [CROWN_SVG] } }],
  ];

  for (const [label, pipeOpts, hostExtra, writeOpts] of variants) {
    const dom = createTestDom();
    const pipe = createFragmentPipeline({ domAdapter: dom, ...pipeOpts });
    const root = dom.createElement('div');
    pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: '', ...hostExtra });
    const dec = pipe.writeHtml('h', crownHtml(2), writeOpts);
    const st = pipe.getHostStats('h');

    assert.equal(dec.route, 'l3', `${label}: route stays l3`);
    assert.deepEqual(dec.reasons, ['unsupported-complex-skeleton'], `${label}: classifier reason preserved`);
    assert.equal(dec.reasonCode, FALLBACK_REASON_CODES.BRIDGE_REJECT, `${label}: reasonCode preserved`);
    assert.equal(dec.innerHtmlFullWrite, true, `${label}: native innerHTML actually executed`);
    assert.equal(st.l3FallbackCount, 1, `${label}: L3 counted once`);
    assert.equal(st.keyedReconcileCount, 0, `${label}: never counted as keyed-reconcile`);
    assert.equal(st.slotPatchL1Count + st.slotPatchL2TextCount + st.slotPatchAttrCount, 0, `${label}: never counted as slot patch`);
    assert.equal(st.planReconcileCalls, 0, `${label}: no plan reconciled`);
    assert.equal(st.ledgerBalanced, true, `${label}: ledger balanced`);
    assertDomMatchesHtml(dom, root, crownHtml(2), `${label}: DOM matches parseHtml`);
  }
});
