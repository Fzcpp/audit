/**
 * M432 VNODE-1b differential parity: JS oracle `src/air-vnode/query.mjs`
 * (querySelector/querySelectorAll/matches/closest) vs the Rust query kernel
 * in `crates/audit-style-kernel/dist-selector-query/audit_style_kernel.wasm`.
 *
 * Covers combinators, structural/nth-of-S pseudos, `:has` lead combinators +
 * M1301 anchor rules, nested `:not/:is/:where/:matches`, all 7 attribute
 * operators + `i`, SVG attr case restoration, class/tag/id, `:lang`/`:dir`,
 * 27 state pseudos via `_pseudo` injection and natural derivation, template
 * inertness walk vs `:has`, scope binding (document/element/fragment),
 * shadowed getAttribute/hasAttribute gates, foreign-shape fallback, encoder
 * limits, ABI status vocabulary, result buffer lifetime, and the frozen dist
 * surfaces.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { matchesElement, closestMatch } from '../../src/air-vnode/query.mjs';
import {
  NO_INDEX,
  MODE_ALL,
  MODE_FIRST,
  MODE_MATCHES,
  MODE_CLOSEST,
  STATUS,
  STATE_BITS,
  PSEUDO_BITS,
  Vq1EncodeError,
  QUERY_WASM_PATH,
  encodeVq1Snapshot,
  decodeVq1Snapshot,
  instantiateQueryKernel,
  parseQueryProgram,
  stageQueryProgram,
  runQueryRaw,
  kernelQueryAll,
  kernelQueryOne,
  kernelMatches,
  kernelClosest,
} from './vq1-encode.mjs';

function assertSameNodes(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label}: length ${actual.length} != ${expected.length}`);
  for (let i = 0; i < expected.length; i++) {
    assert.strictEqual(actual[i], expected[i], `${label}: node ${i} identity mismatch`);
  }
}

function buildDoc() {
  const doc = createVirtualDocument();
  doc.body.innerHTML = [
    '<div id="root" class="wrap item">',
    '  <ul id="list">',
    '    <li id="a" class="item card" data-n="1" data-x="alpha beta" data-y="en-US" data-z="AbCdEf" data-e="">one</li>',
    '    <li id="b" class="card" data-n="2" data-x="beta">two</li>',
    '    <li id="c" class="item card" data-n="3" data-x="alphabet">three</li>',
    '  </ul>',
    '  <div id="deep"><span id="deep-span" class="card">deep</span><i id="void-i"></i></div>',
    '  <p id="note" class="card">note</p>',
    '  <form id="form1">',
    '    <input id="in-text" type="text" required placeholder="p">',
    '    <input id="in-valid" type="text" value="ok">',
    '    <input id="in-disabled" type="text" disabled>',
    '    <input id="in-check" type="checkbox" checked>',
    '    <input id="in-indet" type="checkbox">',
    '    <input id="in-num" type="number" min="1" max="10" value="5">',
    '    <input id="in-num-out" type="number" min="1" max="10" value="20">',
    '    <input id="in-ro" type="text" readonly value="x">',
    '    <input id="in-hidden" type="hidden">',
    '    <input id="in-submit" type="submit" value="Go">',
    '    <button id="btn-submit" type="submit">Send</button>',
    '    <textarea id="ta" placeholder="t"></textarea>',
    '    <select id="sel"><option id="opt1" value="1">1</option><option id="opt2" selected>2</option></select>',
    '    <fieldset id="fs" disabled><legend id="leg"><input id="in-leg"></legend><input id="in-fs"></fieldset>',
    '    <optgroup id="og" disabled><option id="opt-og">x</option></optgroup>',
    '  </form>',
    '  <div id="ce" contenteditable="true"><span id="ce-child"></span></div>',
    '  <div id="ce-false" contenteditable="false"><span id="ce-false-child"></span></div>',
    '  <a id="link-rel" href="page.html">rel</a>',
    '  <a id="link-frag" href="#frag">frag</a>',
    '  <a id="link-abs" href="https://example.com/">abs</a>',
    '  <a id="link-proto" href="//example.com/">proto</a>',
    '  <area id="area-link" href="#a">',
    '  <link id="link-el" href="x.css">',
    '  <div id="lang-en" lang="en-US"><span id="lang-en-leaf"></span></div>',
    '  <div id="lang-de" lang="de"><span id="lang-de-leaf"></span></div>',
    '  <div id="lang-xml" xml:lang="fr" lang="de"><span id="lang-xml-leaf"></span></div>',
    '  <div id="lang-empty" lang=""><span id="lang-empty-leaf"></span></div>',
    '  <div id="dir-ltr" dir="ltr"><span id="dir-ltr-leaf"></span></div>',
    '  <div id="dir-rtl" dir="rtl"><span id="dir-rtl-leaf"></span></div>',
    '  <div id="dir-auto-rtl" dir="auto">مرحبا<span id="dir-auto-rtl-leaf"></span></div>',
    '  <div id="dir-auto-ltr" dir="auto">Hello<span id="dir-auto-ltr-leaf"></span></div>',
    '  <div id="dir-auto-none" dir="auto"><span id="dir-auto-none-leaf"></span></div>',
    '  <svg id="svg1" viewBox="0 0 10 10"><rect id="svg-rect" viewBox="0 0 1 1"></rect></svg>',
    '  <div id="viewbox-html" viewbox="0 0 1 1"></div>',
    '  <template id="tpl"><span id="in-tpl" class="tpl">t</span></template>',
    '  <div id="tpl-host"><template id="tpl2"><b id="in-tpl2">b</b></template><span id="after-tpl"></span></div>',
    '  <div id="ws" data-w="a\u00a0b"></div>',
    '  <div id="uni" data-u="ÄÖ"></div>',
    '  <div id="m1301-w"><div id="m1301-mid"><span id="m1301-s"></span></div></div>',
  ].join('');
  // Injected pseudo states (flagsA).
  doc.getElementById('a')._pseudo.add('hover');
  doc.getElementById('b')._pseudo.add('target');
  doc.getElementById('deep-span')._pseudo.add('visited');
  doc.getElementById('note')._pseudo.add('active');
  doc.getElementById('in-valid')._pseudo.add('autofill');
  doc.getElementById('link-rel')._pseudo.add('user-valid');
  doc.getElementById('c')._pseudo.add('user-invalid');
  // Natural state tweaks.
  doc.getElementById('in-indet').indeterminate = true;
  const focusEl = doc.getElementById('in-text');
  if (typeof focusEl.focus === 'function') focusEl.focus();
  return doc;
}

const CORPUS = [
  // basic / combinators / groups
  '*', 'div', 'DIV', '#a', '.card', '.card.item', '#root > ul > li', '#root li', 'ul li',
  'li + li', 'li ~ li', 'ul + div', 'ul ~ p', '#a, #note', '#note, #a', '#a#b', '*.card',
  // attrs
  '[data-n]', '[data-n="2"]', '[data-n=2]', '[data-n="2" i]', '[data-n=" 2 "]',
  '[data-x~=beta]', '[data-x~="beta gamma"]', '[data-x~=alphabet]', '[data-y|=en]',
  '[data-y|="en-us"]', '[data-y|="en-us" i]', '[data-z^=AbC]', '[data-z^=abc]',
  '[data-z^=abc i]', '[data-z$=CdEf]', '[data-z*=bCd i]', '[data-e=""]', '[data-e^=""]',
  '[data-e$=""]', '[data-e*=""]', '[missing]', '[data-w~=a]', '[data-w~=b]',
  '[data-u="äö" i]', '[data-u="äö"]', '[viewbox]', '[viewBox]', '[VIEWBOX]',
  // structural / nth
  'li:first-child', 'li:last-child', 'li:only-child', 'li:nth-child(2n+1)', 'li:nth-child(odd)',
  'li:nth-child(even)', 'li:nth-child(-n+2)', 'li:nth-child(2)', 'li:nth-child(0)',
  'li:nth-last-child(2)', 'li:nth-last-child(1)', 'li:first-of-type', 'li:last-of-type',
  'li:only-of-type', 'li:nth-of-type(2)', 'li:nth-last-of-type(2)', 'div:first-of-type',
  'div:last-of-type', ':root', ':empty', 'li:nth-child(2n+1 of .card)', 'li:nth-child(1 of .item)',
  'li:nth-child(2 of .item)', 'li:nth-last-child(1 of .item)', 'li:nth-of-type(2 of .item)',
  'li:nth-child(1 of #b)', 'input:nth-of-type(2)', 'span:nth-last-of-type(2)',
  // logical / :has / scope-in-has / M1301
  'li:not(.item)', 'li:not(.item, #c)', ':is(li, p)', ':where(.card)', ':matches(#a, #note)',
  'li:is(.item > span, #a)', ':has(> .card)', ':has(.card)', 'div:has(> ul)',
  'div:has(> ul > li)', 'ul:has(> li + li)', ':has(+ p)', ':has(~ p)', ':has(.card):has(> ul)',
  'li:has(span)', 'div:has(:scope span)', '#m1301-w:has(#m1301-w span)',
  '#m1301-mid:has(#m1301-w span)', 'div:has(:scope > span)', 'div:has(> .tpl)',
  ':has(> #in-tpl)', ':has(#in-tpl)', 'template:has(.tpl)', 'template:has(span)',
  // template inertness
  'span', 'template span', 'template', 'b', 'span:has(+ span)',
  // state pseudos (all 27 + lang/dir)
  ':hover', ':active', ':focus', ':focus-visible', ':focus-within', ':visited', ':target',
  ':checked', ':disabled', ':enabled', ':required', ':optional', ':indeterminate',
  ':default', ':read-only', ':read-write', ':placeholder-shown', ':autofill',
  ':user-invalid', ':user-valid', ':valid', ':invalid', ':in-range', ':out-of-range',
  ':link', ':any-link', ':local-link',
  ':lang(en)', ':lang(EN)', ':lang(de)', ':lang(fr)', ':lang(en-US)', ':lang(zz)',
  ':dir(ltr)', ':dir(rtl)', ':scope',
  // combos
  'input:enabled:required', 'input:not(:disabled):not([type="hidden"])', 'option:default',
  'a:any-link:not(:local-link)', ':is(input, textarea, select):placeholder-shown',
  'form :default', 'fieldset:disabled input', 'fieldset > legend input', 'div :has(> span)',
  ':not(:scope)', 'body > :nth-child(2n)', 'svg [viewbox]', 'svg [viewBox]',
];

const STATE_PSEUDOS = Object.keys(PSEUDO_BITS).filter((n) => n !== 'lang' && n !== 'dir');

test('M432 dist surface: dist-selector-query exposes 31 exports / 28 functions / 0 imports; frozen dists unchanged', async () => {
  const exports = await instantiateQueryKernel();
  const bytes = readFileSync(QUERY_WASM_PATH);
  const mod = new WebAssembly.Module(bytes);
  const names = WebAssembly.Module.exports(mod).map((e) => e.name);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'dist-selector-query must have 0 imports');
  assert.equal(names.length, 31, 'dist-selector-query must have 31 module exports');
  const fns = names.filter((n) => n.startsWith('air_style_')).sort();
  assert.equal(fns.length, 28, 'dist-selector-query must export 28 air_style_* functions');
  for (const want of [
    'air_style_selector_query_abi_version',
    'air_style_selector_query_program_ensure',
    'air_style_selector_query',
    'air_style_selector_query_result_count',
    'air_style_selector_query_result_ptr',
  ]) {
    assert.ok(fns.includes(want), `missing export ${want}`);
  }
  assert.equal(exports.air_style_selector_query_abi_version() >>> 0, 1);

  const frozen = [
    ['dist', 18, 15],
    ['dist-v3', 20, 17],
    ['dist-content', 21, 18],
    ['dist-content-v3', 23, 20],
    ['dist-selector', 26, 23],
  ];
  for (const [dir, exportCount, fnCount] of frozen) {
    const p = fileURLToPath(new URL(`../../crates/audit-style-kernel/${dir}/audit_style_kernel.wasm`, import.meta.url));
    const m = new WebAssembly.Module(readFileSync(p));
    const ex = WebAssembly.Module.exports(m).map((e) => e.name);
    assert.equal(WebAssembly.Module.imports(m).length, 0, `${dir} must have 0 imports`);
    assert.equal(ex.length, exportCount, `${dir} export count`);
    assert.equal(ex.filter((n) => n.startsWith('air_style_')).length, fnCount, `${dir} function count`);
    assert.equal(ex.some((n) => n.startsWith('air_style_selector_query')), false, `${dir} must stay frozen`);
  }
});

test('M432 differential parity: document querySelector/querySelectorAll across corpus', async () => {
  const exports = await instantiateQueryKernel();
  const doc = buildDoc();
  const root = doc.documentElement;
  for (const selector of CORPUS) {
    const oracleAll = [...doc.querySelectorAll(selector)];
    const kAll = kernelQueryAll(exports, root, true, selector);
    assert.equal(kAll.supported, true, `${selector}: snapshot unsupported`);
    assert.equal(kAll.ok, true, `${selector}: kernel status ${kAll.queryStatus ?? kAll.programStatus}`);
    assertSameNodes(kAll.nodes, oracleAll, `querySelectorAll(${selector})`);
    const oracleOne = doc.querySelector(selector);
    const kOne = kernelQueryOne(exports, root, true, selector);
    assert.equal(kOne.ok, true, `${selector}: queryOne status`);
    assert.strictEqual(kOne.node, oracleOne, `querySelector(${selector})`);
  }
});

test('M432 differential parity: element matches/closest/querySelectorAll/querySelector', async () => {
  const exports = await instantiateQueryKernel();
  const doc = buildDoc();
  const all = [...doc.querySelectorAll('*')];
  const selectors = [
    '*', 'div', '#a', '.card', '.card.item', '#root > ul > li', 'ul li', 'li + li', 'li ~ li',
    'li:first-child', 'li:last-child', 'li:nth-child(2n+1)', 'li:nth-last-child(2)',
    'li:nth-of-type(2)', 'li:nth-child(2 of .item)', ':root', ':empty', ':scope',
    'li:not(.item)', ':is(li, p)', ':where(.card)', ':has(> .card)', ':has(.card)',
    'div:has(> ul > li)', ':has(+ p)', ':has(~ p)', 'div:has(:scope span)',
    '#m1301-mid:has(#m1301-w span)', 'span', 'template span', 'template',
    ':hover', ':active', ':focus', ':focus-visible', ':focus-within', ':visited', ':target',
    ':checked', ':disabled', ':enabled', ':required', ':optional', ':indeterminate',
    ':default', ':read-only', ':read-write', ':placeholder-shown', ':valid', ':invalid',
    ':in-range', ':out-of-range', ':link', ':any-link', ':local-link', ':lang(en)',
    ':lang(fr)', ':dir(ltr)', ':dir(rtl)', '[data-n="2"]', '[data-x~=beta]',
    '[data-u="äö" i]', '[viewbox]', 'input:enabled:required',
  ];
  for (const selector of selectors) {
    for (const el of all) {
      const oracleMatch = matchesElement(el, selector);
      const kMatch = kernelMatches(exports, el, selector);
      assert.equal(kMatch.ok, true, `${selector}: matches status`);
      assert.equal(kMatch.matched, oracleMatch, `matches(${selector}) on #${el.getAttribute('id')}`);
      const oracleClosest = closestMatch(el, selector);
      const kClosest = kernelClosest(exports, el, selector);
      assert.equal(kClosest.ok, true, `${selector}: closest status`);
      assert.strictEqual(kClosest.node, oracleClosest, `closest(${selector}) from #${el.getAttribute('id')}`);
    }
    for (const el of all) {
      const oracleSub = [...el.querySelectorAll(selector)];
      const kSub = kernelQueryAll(exports, el, false, selector);
      assert.equal(kSub.ok, true, `${selector}: element querySelectorAll status`);
      assertSameNodes(kSub.nodes, oracleSub, `#${el.getAttribute('id')}.querySelectorAll(${selector})`);
    }
  }
  // querySelector on a few elements for every selector
  const sample = all.filter((el) => ['root', 'list', 'deep', 'form1', 'tpl-host'].includes(el.getAttribute('id')));
  for (const selector of selectors) {
    for (const el of sample) {
      const oracleOne = el.querySelector(selector);
      const kOne = kernelQueryOne(exports, el, false, selector);
      assert.equal(kOne.ok, true, `${selector}: element querySelector status`);
      assert.strictEqual(kOne.node, oracleOne, `#${el.getAttribute('id')}.querySelector(${selector})`);
    }
  }
});

test('M432 differential parity: fragment/template content scope and template inertness', async () => {
  const exports = await instantiateQueryKernel();
  const doc = buildDoc();
  const tpl = doc.getElementById('tpl');
  const frag = tpl.content;
  for (const selector of ['span', ':scope', ':scope > span', ':root', '.tpl', ':has(.tpl)']) {
    const oracleAll = [...frag.querySelectorAll(selector)];
    const kAll = kernelQueryAll(exports, frag, false, selector);
    assert.equal(kAll.ok, true, `frag querySelectorAll(${selector}) status`);
    assertSameNodes(kAll.nodes, oracleAll, `frag.querySelectorAll(${selector})`);
    const oracleOne = frag.querySelector(selector);
    const kOne = kernelQueryOne(exports, frag, false, selector);
    assert.strictEqual(kOne.node, oracleOne, `frag.querySelector(${selector})`);
  }
  // document-level query never walks template children; :has candidate walk
  // reaches them but parent-chain anchoring stops at the content fragment.
  const oracleSpans = [...doc.querySelectorAll('span')];
  const kTplInert = kernelQueryAll(exports, doc.documentElement, true, 'span');
  assert.equal(kTplInert.ok, true);
  assertSameNodes(kTplInert.nodes, oracleSpans, 'document span walk');
  assert.equal(kTplInert.nodes.some((e) => e.id === 'in-tpl'), false, 'template children must be walk-inert');
  assert.equal([...doc.querySelectorAll(':has(#in-tpl)')].length, 0);
  const kHas = kernelQueryAll(exports, doc.documentElement, true, ':has(#in-tpl)');
  assert.equal(kHas.ok, true);
  assertSameNodes(kHas.nodes, [...doc.querySelectorAll(':has(#in-tpl)')], ':has(#in-tpl)');
  // template element itself as query root walks its children
  const tplSpans = [...tpl.querySelectorAll('span')];
  assert.deepEqual(tplSpans.map((e) => e.id), ['in-tpl']);
  const kTplRoot = kernelQueryAll(exports, tpl, false, 'span');
  assert.equal(kTplRoot.ok, true);
  assertSameNodes(kTplRoot.nodes, tplSpans, 'template.querySelectorAll(span)');
  // parent-chain selectors never cross the content fragment
  for (const sel of ['template span', 'template > span', ':has(.tpl)', ':has(span)']) {
    assert.equal(kernelMatches(exports, tpl, sel).matched, matchesElement(tpl, sel), `template matches(${sel})`);
    const inTpl = tpl.childNodes[0];
    assert.equal(inTpl.id, 'in-tpl');
    assert.equal(kernelMatches(exports, inTpl, sel).matched, matchesElement(inTpl, sel), `in-tpl matches(${sel})`);
    assert.strictEqual(kernelClosest(exports, inTpl, 'template').node, closestMatch(inTpl, 'template'), 'in-tpl closest(template)');
  }
});

test('M432 state pseudo flag parity: flagsA/flagsB derivation vs JS oracle for every element', async () => {
  const exports = await instantiateQueryKernel();
  const doc = buildDoc();
  const all = [...doc.querySelectorAll('*')];
  for (const pseudo of STATE_PSEUDOS) {
    const selector = `:${pseudo}`;
    for (const el of all) {
      const oracle = matchesElement(el, selector);
      const k = kernelMatches(exports, el, selector);
      assert.equal(k.ok, true, `${selector} kernel status`);
      assert.equal(k.matched, oracle, `${selector} on #${el.getAttribute('id')}`);
    }
  }
  // Decoded snapshot flagsA/flagsB cross-check against live predicates.
  const enc = encodeVq1Snapshot(doc.documentElement, { includeRoot: true });
  assert.equal(enc.supported, true);
  const decoded = decodeVq1Snapshot(enc.bytes);
  assert.equal(decoded.header.magic, 'VQ1\0');
  assert.equal(decoded.header.version, 1);
  assert.equal(decoded.nodes.length, enc.nodes.length);
  for (let i = 0; i < enc.nodes.length; i++) {
    const el = enc.nodes[i];
    const row = decoded.nodes[i];
    assert.equal(row.tag, String(el.tagName || '').toUpperCase(), `node ${i} tag`);
    for (const [name, bit] of Object.entries(PSEUDO_BITS)) {
      const injected = !!(el._pseudo && el._pseudo.has(name));
      assert.equal((row.flagsA & bit) !== 0, injected, `node ${i} flagsA bit ${name}`);
    }
    assert.equal((row.flagsB & STATE_BITS.isTemplate) !== 0, el._tagLower === 'template', `node ${i} isTemplate bit`);
    assert.equal((row.flagsB & STATE_BITS.isSvg) !== 0, el._svgNamespace === true, `node ${i} isSvg bit`);
    assert.equal((row.flagsB & STATE_BITS.disableable) !== 0, ['button', 'input', 'select', 'textarea', 'optgroup', 'option', 'fieldset', 'object'].includes(el._tagLower), `node ${i} disableable bit`);
  }
});

test('M432 shadowed getAttribute/hasAttribute gates stay kernel-eligible and match JS', async () => {
  const exports = await instantiateQueryKernel();
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.setAttribute('data-k', 'v');
  el.setAttribute('id', 'orig');
  el.setAttribute('class', 'hot');
  doc.body.appendChild(el);
  const origGet = el.getAttribute;
  const origHas = el.hasAttribute;
  const selectors = ['[data-k="v"]', '[class~="hot"]', '#orig', '.hot', ':disabled'];
  const check = (label) => {
    for (const sel of selectors) {
      assert.equal(kernelMatches(exports, el, sel).matched, matchesElement(el, sel), `${label}: ${sel}`);
    }
  };
  check('no shadow');
  el.getAttribute = () => null;
  check('getAttribute null shadow');
  el.getAttribute = (name) => (name === 'id' ? 'shadow-id' : null);
  assert.equal(matchesElement(el, '#shadow-id'), true);
  assert.equal(kernelMatches(exports, el, '#shadow-id').matched, true);
  assert.equal(kernelMatches(exports, el, '#orig').matched, false);
  assert.equal(kernelMatches(exports, el, '[data-k="v"]').matched, false);
  el.getAttribute = origGet;
  el.hasAttribute = () => false;
  check('hasAttribute false shadow');
  el.hasAttribute = () => true;
  check('hasAttribute true shadow');
  el.hasAttribute = origHas;
  // encoder keeps the shadowed element eligible (not foreign)
  el.getAttribute = () => null;
  const enc = encodeVq1Snapshot(el, { includeRoot: true });
  assert.equal(enc.supported, true, 'shadowed VElement must stay kernel-eligible');
});

test('M432 foreign shape fallback and encoder limits', async () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<div id="ok"><span id="child"></span></div>';
  const foreign = { nodeType: 1, childNodes: [], parentNode: null };
  assert.equal(encodeVq1Snapshot(foreign, { includeRoot: true }).supported, false);
  const host = doc.getElementById('ok');
  const fakeChild = { nodeType: 1, parentNode: host, childNodes: [] };
  host.childNodes.push(fakeChild);
  assert.equal(encodeVq1Snapshot(host, { includeRoot: true }).supported, false);
  host.childNodes.pop();
  assert.equal(encodeVq1Snapshot(host, { includeRoot: true }).supported, true);
  assert.throws(() => encodeVq1Snapshot(host, { includeRoot: true, maxNodes: 1 }), Vq1EncodeError);
  assert.throws(() => encodeVq1Snapshot(host, { includeRoot: true, maxBytes: 8 }), Vq1EncodeError);
});

test('M432 ABI status vocabulary, program_ensure staging and result lifetime', async () => {
  const exports = await instantiateQueryKernel();
  const doc = buildDoc();
  const enc = encodeVq1Snapshot(doc.documentElement, { includeRoot: true });
  assert.equal(enc.supported, true);
  const snapshot = enc.bytes;
  const scope = enc.rootIndex;
  const aIdx = enc.indexByNode.get(doc.getElementById('a'));
  const bIdx = enc.indexByNode.get(doc.getElementById('b'));
  const cIdx = enc.indexByNode.get(doc.getElementById('c'));

  // happy path through the selector_parse program buffer
  const program = parseQueryProgram(exports, 'li.card');
  assert.equal(program.ok, true);
  let r = runQueryRaw(exports, snapshot, program, MODE_ALL, 0, scope);
  assert.equal(r.status, STATUS.OK);
  assert.deepEqual(r.results, [aIdx, bIdx, cIdx]);
  // program staged via program_ensure
  const staged = stageQueryProgram(exports, new Uint8Array(exports.memory.buffer.slice(program.ptr, program.ptr + program.len)));
  assert.equal(staged.ok, true);
  r = runQueryRaw(exports, snapshot, staged, MODE_ALL, 0, scope);
  assert.equal(r.status, STATUS.OK);
  assert.deepEqual(r.results, [aIdx, bIdx, cIdx]);
  // result buffer is cleared by program_ensure and by failures
  assert.notEqual(exports.air_style_selector_query_result_ptr() >>> 0, 0);
  exports.air_style_selector_query_program_ensure(1);
  assert.equal(exports.air_style_selector_query_result_count() >>> 0, 0);
  assert.equal(exports.air_style_selector_query_result_ptr() >>> 0, 0);

  // parseQueryProgram writes selector text into the arena Style slot, so the
  // snapshot must be staged AFTER all programs are parsed.
  const stageSnapshot = (bytes) => {
    const ptr = exports.air_style_input_ensure(bytes.length) >>> 0;
    new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  };
  const call = (snapPtrArg, snapLen, progPtr, progLen, mode, target, scopeArg) =>
    exports.air_style_selector_query(snapPtrArg, snapLen, progPtr, progLen, mode, target, scopeArg) >>> 0;

  const stageSelector = (selector) => {
    const parsed = parseQueryProgram(exports, selector);
    assert.equal(parsed.ok, true);
    const bytes = new Uint8Array(exports.memory.buffer.slice(parsed.ptr, parsed.ptr + parsed.len));
    const stagedProgram = stageQueryProgram(exports, bytes);
    assert.equal(stagedProgram.ok, true);
    return { ptr: stagedProgram.ptr, len: stagedProgram.len, bytes };
  };

  // Parse + stage one program at a time (parseQueryProgram resets the arena
  // Style slot and the selector program buffer; program_ensure replaces the
  // query program buffer).
  let goodStage = stageSelector('li.card');
  const snapPtr = stageSnapshot(snapshot);
  assert.equal(call(snapPtr, snapshot.length, goodStage.ptr, goodStage.len, 9, 0, scope), STATUS.INVALID_MODE);
  assert.equal(call(snapPtr, snapshot.length, goodStage.ptr, 0, MODE_ALL, 0, scope), STATUS.EMPTY_PROGRAM);
  assert.equal(call(snapPtr, 0, goodStage.ptr, goodStage.len, MODE_ALL, 0, scope), STATUS.INVALID_SNAPSHOT);
  assert.equal(call(snapPtr, snapshot.length, goodStage.ptr, goodStage.len, MODE_MATCHES, 999, scope), STATUS.INVALID_TARGET);
  assert.equal(call(snapPtr, snapshot.length, goodStage.ptr, goodStage.len, MODE_CLOSEST, 999, scope), STATUS.INVALID_TARGET);
  assert.equal(call(snapPtr, snapshot.length, goodStage.ptr, goodStage.len, MODE_ALL, 0, 999), STATUS.INVALID_SCOPE);
  assert.equal(call(snapPtr, snapshot.length, goodStage.ptr, goodStage.len, MODE_MATCHES, 0, 999), STATUS.INVALID_SCOPE);
  assert.equal(call(1, 16, goodStage.ptr, goodStage.len, MODE_ALL, 0, scope), STATUS.OUT_OF_BOUNDS);
  assert.equal(call(snapPtr + 1, snapshot.length - 1, goodStage.ptr, goodStage.len, MODE_ALL, 0, scope), STATUS.MISALIGNED);
  assert.equal(call(snapPtr, snapshot.length, 1, goodStage.len, MODE_ALL, 0, scope), STATUS.OUT_OF_BOUNDS);
  assert.equal(call(snapPtr, snapshot.length, goodStage.ptr + 1, goodStage.len - 1, MODE_ALL, 0, scope), STATUS.MISALIGNED);

  // invalid program content (bad magic)
  const badBytes = new Uint8Array(goodStage.bytes.slice());
  badBytes[0] = 0x58;
  const badStage = stageQueryProgram(exports, badBytes);
  assert.equal(badStage.ok, true);
  assert.equal(call(snapPtr, snapshot.length, badStage.ptr, badStage.len, MODE_ALL, 0, scope), STATUS.INVALID_PROGRAM);
  assert.equal(exports.air_style_selector_query_result_count() >>> 0, 0);

  // re-stage the good program, then invalid snapshot content -> 1 / graph -> 2
  goodStage = stageQueryProgram(exports, goodStage.bytes);
  assert.equal(goodStage.ok, true);
  const badSnap = new Uint8Array(snapshot.slice());
  badSnap[0] = 0x58;
  const badSnapPtr = stageSnapshot(badSnap);
  assert.equal(call(badSnapPtr, badSnap.length, goodStage.ptr, goodStage.len, MODE_ALL, 0, scope), STATUS.INVALID_SNAPSHOT);
  const graphSnap = new Uint8Array(snapshot.slice());
  new DataView(graphSnap.buffer).setUint32(72, 999, true);
  const graphPtr = stageSnapshot(graphSnap);
  assert.equal(call(graphPtr, graphSnap.length, goodStage.ptr, goodStage.len, MODE_ALL, 0, scope), STATUS.INVALID_SNAPSHOT_GRAPH);

  // :scope mode semantics through the raw ABI
  const scopeStage = stageSelector(':scope');
  const scopeSnapPtr = stageSnapshot(snapshot);
  let status = call(scopeSnapPtr, snapshot.length, scopeStage.ptr, scopeStage.len, MODE_MATCHES, aIdx, aIdx);
  assert.equal(status, STATUS.OK);
  assert.equal(exports.air_style_selector_query_result_count() >>> 0, 1);
  status = call(scopeSnapPtr, snapshot.length, scopeStage.ptr, scopeStage.len, MODE_ALL, 0, NO_INDEX);
  assert.equal(status, STATUS.OK);
  assert.equal(exports.air_style_selector_query_result_count() >>> 0, 0, 'non-element scope never matches :scope');
});
