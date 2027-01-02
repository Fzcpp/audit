/**
 * M451 VNODE-1b query caller wiring: differential parity of the production
 * air-vnode query entry points (querySelector/querySelectorAll/matches/closest
 * + closestMatch/collectElements/collectMatchingElements) when the Rust
 * selector-query kernel is injected (unified core selector-query exports, M432) against the
 * JS matcher oracle (`src/air-vnode/query.mjs`, no provider).
 *
 * Covers:
 *   - production VQ1 encoder (`src/air-vnode/vq1-encode.mjs`) byte-identical
 *     to the M432 reference encoder + decoded flagsA/flagsB parity;
 *   - `createQueryCoreAdapter` feature-detect (absent/partial => null) and
 *     fail-closed validation (wrong ABI, invalid memory, non-callable export);
 *   - document/element/fragment/template querySelector/All/matches/closest,
 *     closestMatch, collectElements/collectMatchingElements parity across
 *     combinators, structural/nth-of-S pseudos, :has, :not/:is/:where/:matches,
 *     attrs, lang/dir, all state pseudos, template inertness and :scope;
 *   - #id / bare-tag entry points also route through the bound kernel
 *     (kernel-first, no JS fast-path shortcut);
 *   - SelectorSyntaxError semantics unchanged with the kernel injected;
 *   - fallback on absent provider / provider returning null, fail-closed on
 *     provider throw / foreign shapes, and module-level provider precedence.
 */

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  SelectorSyntaxError,
  matchesElement,
  closestMatch,
  collectElements,
  collectMatchingElements,
  queryAll,
  queryOne,
} from '../../src/air-vnode/query.mjs';
import {
  VQ1_MAGIC,
  VQ1_VERSION,
  VQ1_NO_INDEX,
  VQ1_PSEUDO_BITS,
  VQ1_STATE_BITS,
  Vq1EncodeError,
  encodeVq1Snapshot,
} from '../../src/air-vnode/vq1-encode.mjs';
import {
  QUERY_CORE_ADAPTER_ERROR,
  QUERY_CORE_REQUIRED_EXPORTS,
  QUERY_KERNEL_MODE,
  QueryCoreAdapterError,
  createQueryCoreAdapter,
  setQueryKernelProvider,
  resolveQueryCoreAdapter,
} from '../../src/air-vnode/query-core-adapter.mjs';
import {
  PSEUDO_BITS,
  STATE_BITS,
  decodeVq1Snapshot,
  encodeVq1Snapshot as encodeTestVq1,
  instantiateQueryKernel,
} from './vq1-encode.mjs';

afterEach(() => {
  setQueryKernelProvider(null);
});

function assertSameNodes(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label}: length ${actual.length} != ${expected.length}`);
  for (let i = 0; i < expected.length; i++) {
    assert.strictEqual(actual[i], expected[i], `${label}: node ${i} identity mismatch`);
  }
}

function wrapExports(exports, counts) {
  const wrapped = {};
  for (const key of Object.keys(exports)) {
    const value = exports[key];
    if (typeof value === 'function') {
      wrapped[key] = (...args) => {
        if (key === 'air_style_selector_query') counts.queries++;
        else if (key === 'air_style_selector_parse') counts.parses++;
        else if (key === 'air_style_input_ensure') counts.inputEnsures++;
        return value.apply(exports, args);
      };
    } else {
      wrapped[key] = value;
    }
  }
  return wrapped;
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
    '  <div id="injected" class="inj"></div>',
  ].join('');
  // Injected pseudo states (flagsA) across the 27 state pseudos + lang/dir.
  doc.getElementById('a')._pseudo.add('hover');
  doc.getElementById('b')._pseudo.add('target');
  doc.getElementById('deep-span')._pseudo.add('visited');
  doc.getElementById('note')._pseudo.add('active');
  doc.getElementById('in-valid')._pseudo.add('autofill');
  doc.getElementById('link-rel')._pseudo.add('user-valid');
  doc.getElementById('c')._pseudo.add('user-invalid');
  const injected = doc.getElementById('injected');
  for (const name of Object.keys(VQ1_PSEUDO_BITS)) injected._pseudo.add(name);
  // Natural state tweaks.
  doc.getElementById('in-indet').indeterminate = true;
  const focusEl = doc.getElementById('in-text');
  if (typeof focusEl.focus === 'function') focusEl.focus();
  return doc;
}

const CORPUS = [
  '*', 'div', 'DIV', '#a', '.card', '.card.item', '#root > ul > li', '#root li', 'ul li',
  'li + li', 'li ~ li', 'ul + div', 'ul ~ p', '#a, #note', '#note, #a', '#a#b', '*.card',
  '[data-n]', '[data-n="2"]', '[data-n=2]', '[data-n="2" i]', '[data-n=" 2 "]',
  '[data-x~=beta]', '[data-x~="beta gamma"]', '[data-x~=alphabet]', '[data-y|=en]',
  '[data-y|="en-us"]', '[data-y|="en-us" i]', '[data-z^=AbC]', '[data-z^=abc]',
  '[data-z^=abc i]', '[data-z$=CdEf]', '[data-z*=bCd i]', '[data-e=""]', '[data-e^=""]',
  '[data-e$=""]', '[data-e*=""]', '[missing]', '[data-w~=a]', '[data-w~=b]',
  '[data-u="äö" i]', '[data-u="äö"]', '[viewbox]', '[viewBox]', '[VIEWBOX]',
  'li:first-child', 'li:last-child', 'li:only-child', 'li:nth-child(2n+1)', 'li:nth-child(odd)',
  'li:nth-child(even)', 'li:nth-child(-n+2)', 'li:nth-child(2)', 'li:nth-child(0)',
  'li:nth-last-child(2)', 'li:nth-last-child(1)', 'li:first-of-type', 'li:last-of-type',
  'li:only-of-type', 'li:nth-of-type(2)', 'li:nth-last-of-type(2)', 'div:first-of-type',
  'div:last-of-type', ':root', ':empty', 'li:nth-child(2n+1 of .card)', 'li:nth-child(1 of .item)',
  'li:nth-child(2 of .item)', 'li:nth-last-child(1 of .item)', 'li:nth-of-type(2 of .item)',
  'li:nth-child(1 of #b)', 'input:nth-of-type(2)', 'span:nth-last-of-type(2)',
  'li:not(.item)', 'li:not(.item, #c)', ':is(li, p)', ':where(.card)', ':matches(#a, #note)',
  'li:is(.item > span, #a)', ':has(> .card)', ':has(.card)', 'div:has(> ul)',
  'div:has(> ul > li)', 'ul:has(> li + li)', ':has(+ p)', ':has(~ p)', ':has(.card):has(> ul)',
  'li:has(span)', 'div:has(:scope span)', '#m1301-w:has(#m1301-w span)',
  '#m1301-mid:has(#m1301-w span)', 'div:has(:scope > span)', 'div:has(> .tpl)',
  ':has(> #in-tpl)', ':has(#in-tpl)', 'template:has(.tpl)', 'template:has(span)',
  'span', 'template span', 'template', 'b', 'span:has(+ span)',
  ':hover', ':active', ':focus', ':focus-visible', ':focus-within', ':visited', ':target',
  ':checked', ':disabled', ':enabled', ':required', ':optional', ':indeterminate',
  ':default', ':read-only', ':read-write', ':placeholder-shown', ':autofill',
  ':user-invalid', ':user-valid', ':valid', ':invalid', ':in-range', ':out-of-range',
  ':link', ':any-link', ':local-link',
  ':lang(en)', ':lang(EN)', ':lang(de)', ':lang(fr)', ':lang(en-US)', ':lang(zz)',
  ':dir(ltr)', ':dir(rtl)', ':scope',
  'input:enabled:required', 'input:not(:disabled):not([type="hidden"])', 'option:default',
  'a:any-link:not(:local-link)', ':is(input, textarea, select):placeholder-shown',
  'form :default', 'fieldset:disabled input', 'fieldset > legend input', 'div :has(> span)',
  ':not(:scope)', 'body > :nth-child(2n)', 'svg [viewbox]', 'svg [viewBox]',
  ':not(:is(.item))', 'li:has(+ li)',
];

const ELEMENT_SELECTORS = [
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
  '[data-u="äö" i]', '[viewbox]', 'input:enabled:required', 'a:any-link:not(:local-link)',
];

// ---- independent state predicates (test oracle for flagsB bits) ----

function isDisableableTag(el) {
  return ['button', 'input', 'select', 'textarea', 'optgroup', 'option', 'fieldset', 'object']
    .includes(el._tagLower);
}
function isDisabledOracle(el) {
  if (el._pseudo.has('disabled')) return true;
  if (el.disabled === true) return true;
  if (el.hasAttribute('disabled')) return true;
  let cur = el.parentNode;
  while (cur) {
    if (cur.nodeType === 1 && cur._tagLower === 'fieldset' && cur.hasAttribute('disabled')) {
      let par = el.parentNode;
      let inFirstLegend = false;
      while (par && par !== cur) {
        if (par.nodeType === 1 && par._tagLower === 'legend' && par.parentNode === cur) {
          let firstLegend = null;
          for (const c of cur.childNodes) {
            if (c.nodeType === 1 && c._tagLower === 'legend') { firstLegend = c; break; }
          }
          inFirstLegend = firstLegend === par;
          break;
        }
        par = par.parentNode;
      }
      if (!inFirstLegend) return true;
    }
    cur = cur.parentNode;
  }
  if (el._tagLower === 'option') {
    let opt = el.parentNode;
    while (opt && !(opt.nodeType === 1 && opt._tagLower === 'select')) {
      if (opt.nodeType === 1 && opt._tagLower === 'optgroup' && opt.hasAttribute('disabled')) return true;
      opt = opt.parentNode;
    }
  }
  return false;
}
function hasNonEmptyTextChildOracle(el) {
  for (const c of el.childNodes) {
    if (c.nodeType === 3 && String(c.data ?? '').length > 0) return true;
  }
  return false;
}
function linkBitsOracle(el) {
  let link = false;
  if (el.nodeType === 1 && el.hasAttribute('href')) {
    const t = el._tagLower;
    if (t === 'a' || t === 'area' || t === 'link') link = true;
  }
  if (!link) return { link: false, local: false };
  const href = String(el.getAttribute('href') ?? '').trim();
  let local = true;
  if (href.startsWith('#')) local = true;
  else if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) local = false;
  return { link: true, local };
}

test('M451 production VQ1 encoder is byte-identical to the M432 reference encoder and deterministic', () => {
  const doc = buildDoc();
  const tpl = doc.getElementById('tpl');
  const detached = doc.createElement('div');
  detached.id = 'detached';
  const child = doc.createElement('span');
  child.id = 'detached-child';
  detached.appendChild(child);
  const frag = doc.createDocumentFragment();
  const fragDiv = doc.createElement('p');
  fragDiv.id = 'frag-p';
  frag.appendChild(fragDiv);
  const roots = [
    [doc.documentElement, true],
    [doc.getElementById('root'), false],
    [doc.getElementById('form1'), true],
    [tpl, false],
    [tpl.content, false],
    [detached, true],
    [frag, false],
    [doc, true],
  ];
  for (const [root, includeRoot] of roots) {
    const prod = encodeVq1Snapshot(root, { includeRoot });
    const ref = encodeTestVq1(root, { includeRoot });
    assert.equal(prod.supported, true, `production encoder unsupported for root ${root.nodeName || root.nodeType}`);
    assert.equal(ref.supported, true);
    assert.equal(prod.bytes.length, ref.bytes.length, 'byte length mismatch vs M432 reference encoder');
    for (let i = 0; i < ref.bytes.length; i++) {
      assert.equal(prod.bytes[i], ref.bytes[i], `byte ${i} mismatch vs M432 reference encoder`);
    }
    const again = encodeVq1Snapshot(root, { includeRoot });
    assert.equal(again.bytes.length, prod.bytes.length);
    for (let i = 0; i < prod.bytes.length; i++) assert.equal(again.bytes[i], prod.bytes[i], `determinism byte ${i}`);
    const decoded = decodeVq1Snapshot(prod.bytes);
    assert.equal(decoded.header.magic, VQ1_MAGIC);
    assert.equal(decoded.header.version, VQ1_VERSION);
    assert.equal(decoded.nodes.length, prod.nodes.length);
  }
});

test('M451 decoded VQ1 flagsA/flagsB match live object-layer state predicates', () => {
  const doc = buildDoc();
  const enc = encodeVq1Snapshot(doc.documentElement, { includeRoot: true });
  assert.equal(enc.supported, true);
  const decoded = decodeVq1Snapshot(enc.bytes);
  for (let i = 0; i < enc.nodes.length; i++) {
    const el = enc.nodes[i];
    const row = decoded.nodes[i];
    assert.equal(row.tag, String(el.tagName || '').toUpperCase(), `node ${i} tag`);
    for (const [name, bit] of Object.entries(VQ1_PSEUDO_BITS)) {
      assert.equal((row.flagsA & bit) !== 0, el._pseudo.has(name), `node ${i} flagsA ${name}`);
    }
    const fb = row.flagsB;
    assert.equal((fb & VQ1_STATE_BITS.disableable) !== 0, isDisableableTag(el), `node ${i} disableable`);
    assert.equal((fb & VQ1_STATE_BITS.effectiveDisabled) !== 0, isDisabledOracle(el), `node ${i} effectiveDisabled`);
    assert.equal((fb & VQ1_STATE_BITS.hasNonEmptyTextChild) !== 0, hasNonEmptyTextChildOracle(el), `node ${i} hasNonEmptyTextChild`);
    assert.equal((fb & VQ1_STATE_BITS.isTemplate) !== 0, el._tagLower === 'template', `node ${i} isTemplate`);
    assert.equal((fb & VQ1_STATE_BITS.isSvg) !== 0, el._svgNamespace === true, `node ${i} isSvg`);
    const lb = linkBitsOracle(el);
    assert.equal((fb & VQ1_STATE_BITS.linkNatural) !== 0, lb.link, `node ${i} linkNatural`);
    assert.equal((fb & VQ1_STATE_BITS.localLinkNatural) !== 0, lb.local, `node ${i} localLinkNatural`);
  }
});

test('M451 encoder limits and foreign-shape fallback', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<div id="ok"><span id="child"></span></div>';
  const host = doc.getElementById('ok');
  assert.equal(encodeVq1Snapshot(host, { includeRoot: true }).supported, true);
  assert.throws(() => encodeVq1Snapshot(host, { includeRoot: true, maxNodes: 1 }), Vq1EncodeError);
  assert.throws(() => encodeVq1Snapshot(host, { includeRoot: true, maxBytes: 8 }), Vq1EncodeError);
  assert.equal(encodeVq1Snapshot({ nodeType: 1, childNodes: [], parentNode: null }, { includeRoot: true }).supported, false);
  const fakeChild = { nodeType: 1, parentNode: host, childNodes: [] };
  host.childNodes.push(fakeChild);
  assert.equal(encodeVq1Snapshot(host, { includeRoot: true }).supported, false);
  host.childNodes.pop();
  assert.equal(encodeVq1Snapshot(null, { includeRoot: true }).supported, false);
  assert.equal(encodeVq1Snapshot({ nodeType: 3, data: 'x' }, { includeRoot: true }).supported, false);
});

test('M451 query-core adapter feature detection and fail-closed validation', async () => {
  const exports = await instantiateQueryKernel();
  assert.equal(createQueryCoreAdapter({ core: null }), null);
  assert.equal(createQueryCoreAdapter({}), null);
  assert.equal(createQueryCoreAdapter({ core: {} }), null);
  // Partial query surface (e.g. default core without selector-query linked) is absent.
  assert.equal(createQueryCoreAdapter({
    core: { air_style_input_ensure: exports.air_style_input_ensure },
  }), null);
  const partial = {};
  for (const name of QUERY_CORE_REQUIRED_EXPORTS.slice(0, 5)) partial[name] = exports[name];
  assert.equal(createQueryCoreAdapter({ core: partial }), null);

  const adapter = createQueryCoreAdapter({ core: exports });
  assert.ok(adapter);
  assert.equal(adapter.abiVersion, 1);
  assert.equal(adapter.selectorAbiVersion, 1);
  const handleAdapter = createQueryCoreAdapter({ core: { exports, memory: exports.memory } });
  assert.ok(handleAdapter);
  handleAdapter.dispose();

  // Wrong ABI versions fail closed.
  const wrongQueryAbi = wrapExports(exports, { queries: 0, parses: 0, inputEnsures: 0 });
  wrongQueryAbi.air_style_selector_query_abi_version = () => 2;
  assert.throws(
    () => createQueryCoreAdapter({ core: wrongQueryAbi }),
    (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.QUERY_ABI_VERSION_MISMATCH,
  );
  const wrongSelectorAbi = wrapExports(exports, { queries: 0, parses: 0, inputEnsures: 0 });
  wrongSelectorAbi.air_style_selector_abi_version = () => 9;
  assert.throws(
    () => createQueryCoreAdapter({ core: wrongSelectorAbi }),
    (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_ABI_VERSION_MISMATCH,
  );
  const throwingProbe = wrapExports(exports, { queries: 0, parses: 0, inputEnsures: 0 });
  throwingProbe.air_style_selector_query_abi_version = () => { throw new Error('boom'); };
  assert.throws(
    () => createQueryCoreAdapter({ core: throwingProbe }),
    (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.ABI_PROBE_FAILED,
  );
  // Present but non-callable export fails closed.
  const nonCallable = wrapExports(exports, { queries: 0, parses: 0, inputEnsures: 0 });
  nonCallable.air_style_selector_query = 42;
  assert.throws(
    () => createQueryCoreAdapter({ core: nonCallable }),
    (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
  );
  // Memory mismatch / invalid memory fail closed.
  const foreignMemory = { buffer: new ArrayBuffer(64) };
  assert.throws(
    () => createQueryCoreAdapter({ core: { exports, memory: foreignMemory } }),
    (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.MEMORY_MISMATCH,
  );
  const noMemory = wrapExports(exports, { queries: 0, parses: 0, inputEnsures: 0 });
  delete noMemory.memory;
  assert.throws(
    () => createQueryCoreAdapter({ core: noMemory }),
    (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.MEMORY_INVALID,
  );
});

test('M451 adapter program cache and raw runQuery status vocabulary', async () => {
  const exports = await instantiateQueryKernel();
  const adapter = createQueryCoreAdapter({ core: exports });
  const program = adapter.programFor('li.card');
  assert.ok(program instanceof Uint8Array);
  assert.equal(String.fromCharCode(program[0], program[1], program[2], program[3]), 'CSP1');
  assert.strictEqual(adapter.programFor('li.card'), program, 'program bytes are cached');
  // Kernel parser rejection / unpaired surrogate throw typed errors (no JS oracle fallback).
  assert.throws(
    () => adapter.programFor('div:is()'),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_SYNTAX
      && err.kernelStatus === 8
      && err.selector === 'div:is()',
  );
  assert.throws(
    () => adapter.programFor('div\uD800'),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED
      && err.reason === 'unpaired-surrogate',
  );

  const doc = buildDoc();
  const enc = encodeVq1Snapshot(doc.documentElement, { includeRoot: true });
  const aIdx = enc.indexByNode.get(doc.getElementById('a'));
  const bIdx = enc.indexByNode.get(doc.getElementById('b'));
  const cIdx = enc.indexByNode.get(doc.getElementById('c'));
  const results = adapter.runQuery({
    snapshotBytes: enc.bytes,
    programBytes: program,
    mode: QUERY_KERNEL_MODE.ALL,
    targetIndex: 0,
    scopeIndex: enc.rootIndex,
    nodeCount: enc.nodes.length,
  });
  assert.deepEqual(results, [aIdx, bIdx, cIdx]);
  const first = adapter.runQuery({
    snapshotBytes: enc.bytes,
    programBytes: program,
    mode: QUERY_KERNEL_MODE.FIRST,
    targetIndex: 0,
    scopeIndex: enc.rootIndex,
    nodeCount: enc.nodes.length,
  });
  assert.deepEqual(first, [aIdx]);
  const match = adapter.runQuery({
    snapshotBytes: enc.bytes,
    programBytes: program,
    mode: QUERY_KERNEL_MODE.MATCHES,
    targetIndex: bIdx,
    scopeIndex: bIdx,
    nodeCount: enc.nodes.length,
  });
  assert.deepEqual(match, [bIdx]);
  const closest = adapter.runQuery({
    snapshotBytes: enc.bytes,
    programBytes: program,
    mode: QUERY_KERNEL_MODE.CLOSEST,
    targetIndex: cIdx,
    scopeIndex: cIdx,
    nodeCount: enc.nodes.length,
  });
  assert.deepEqual(closest, [cIdx]);

  // Invalid program / snapshot / argument / nodeCount fail closed.
  const badProgram = new Uint8Array(program);
  badProgram[0] = 0x58;
  assert.throws(() => adapter.runQuery({
    snapshotBytes: enc.bytes,
    programBytes: badProgram,
    mode: QUERY_KERNEL_MODE.ALL,
    scopeIndex: enc.rootIndex,
    nodeCount: enc.nodes.length,
  }), (err) => err instanceof QueryCoreAdapterError
    && err.code === QUERY_CORE_ADAPTER_ERROR.QUERY_REJECTED && err.status === 3);
  const badSnap = new Uint8Array(enc.bytes);
  badSnap[0] = 0x58;
  assert.throws(() => adapter.runQuery({
    snapshotBytes: badSnap,
    programBytes: program,
    mode: QUERY_KERNEL_MODE.ALL,
    scopeIndex: enc.rootIndex,
    nodeCount: enc.nodes.length,
  }), (err) => err instanceof QueryCoreAdapterError
    && err.code === QUERY_CORE_ADAPTER_ERROR.QUERY_REJECTED && err.status === 1);
  assert.throws(() => adapter.runQuery({
    snapshotBytes: enc.bytes,
    programBytes: program,
    mode: 9,
  }), (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_ARGUMENT);
  assert.throws(() => adapter.runQuery({
    snapshotBytes: enc.bytes,
    programBytes: new Uint8Array(0),
    mode: 0,
  }), (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_ARGUMENT);
  assert.throws(() => adapter.runQuery({
    snapshotBytes: 'nope',
    programBytes: program,
    mode: 0,
  }), (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_ARGUMENT);
  assert.throws(() => adapter.runQuery({
    snapshotBytes: enc.bytes,
    programBytes: program,
    mode: QUERY_KERNEL_MODE.ALL,
    scopeIndex: enc.rootIndex,
    nodeCount: 1,
  }), (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT);

  adapter.dispose();
  assert.throws(() => adapter.programFor('li'), (err) => err instanceof QueryCoreAdapterError
    && err.code === QUERY_CORE_ADAPTER_ERROR.DISPOSED);
});

test('M451 document querySelector/querySelectorAll parity across corpus and kernel fast paths', async () => {
  const exports = await instantiateQueryKernel();
  const doc = buildDoc();
  const oracle = CORPUS.map((selector) => ({
    selector,
    all: [...doc.querySelectorAll(selector)],
    one: doc.querySelector(selector),
  }));

  const counts = { queries: 0, parses: 0, inputEnsures: 0 };
  const wrapped = wrapExports(exports, counts);
  doc.setQueryCoreProvider(wrapped);

  for (const entry of oracle) {
    const gotAll = [...doc.querySelectorAll(entry.selector)];
    assertSameNodes(gotAll, entry.all, `doc.querySelectorAll(${entry.selector})`);
    const gotOne = doc.querySelector(entry.selector);
    assert.strictEqual(gotOne, entry.one, `doc.querySelector(${entry.selector})`);
  }
  assert.ok(counts.queries > 0, 'kernel query export was exercised');

  // Kernel-first: the #id and bare-tag entry points also route through the
  // bound kernel (M533 removed the JS fast-path shortcuts when a kernel is
  // bound); every query increments the air_style_selector_query spy.
  const before = counts.queries;
  assert.strictEqual(doc.querySelector('#a'), doc.getElementById('a'));
  assert.strictEqual(doc.querySelector('#note'), doc.getElementById('note'));
  assert.ok(counts.queries > before, '#id query must route through the kernel');
  const beforeTag = counts.queries;
  assert.strictEqual(doc.querySelector('li'), doc.getElementById('a'));
  assert.strictEqual(doc.querySelector('div'), doc.getElementById('root'));
  assert.ok(counts.queries > beforeTag, 'bare-tag query must route through the kernel');

  // General selectors also call the kernel.
  const beforeGeneral = counts.queries;
  doc.querySelectorAll('li.card');
  assert.ok(counts.queries > beforeGeneral, 'querySelectorAll general selector must call the kernel');
  const beforeFirst = counts.queries;
  doc.querySelector('li.card');
  assert.ok(counts.queries > beforeFirst, 'querySelector general selector must call the kernel');
});

test('M451 element querySelector/All/matches/closest/closestMatch parity', async () => {
  const exports = await instantiateQueryKernel();
  const doc = buildDoc();
  const all = [...doc.querySelectorAll('*')];
  const sampleIds = [
    'root', 'list', 'a', 'b', 'c', 'deep', 'deep-span', 'note', 'form1', 'in-text',
    'in-check', 'in-num-out', 'in-ro', 'ta', 'sel', 'opt2', 'fs', 'in-leg', 'in-fs', 'og',
    'ce', 'ce-false-child', 'link-frag', 'link-abs', 'lang-xml-leaf', 'dir-auto-rtl',
    'svg-rect', 'viewbox-html', 'tpl', 'tpl-host', 'after-tpl', 'injected', 'm1301-mid',
  ];
  const sample = sampleIds.map((id) => doc.getElementById(id)).filter(Boolean);
  const closestSample = sample.filter((el) => ['a', 'c', 'deep-span', 'in-fs', 'opt2', 'link-frag', 'lang-xml-leaf', 'm1301-mid'].includes(el.id));
  const oneSample = sample.filter((el) => ['root', 'list', 'deep', 'form1', 'tpl-host', 'a'].includes(el.id));
  const oracle = [];
  for (const selector of ELEMENT_SELECTORS) {
    for (const el of sample) {
      oracle.push({
        selector,
        el,
        matches: matchesElement(el, selector),
        closest: closestMatch(el, selector),
      });
    }
    for (const el of closestSample) {
      oracle.push({ selector, el, domClosest: el.closest(selector) });
    }
  }
  const oracleSub = [];
  for (const selector of ELEMENT_SELECTORS) {
    for (const el of sample) {
      oracleSub.push({ selector, el, all: [...el.querySelectorAll(selector)] });
    }
    for (const el of oneSample) {
      oracleSub.push({ selector, el, one: el.querySelector(selector) });
    }
  }
  // Exhaustive per-element matches parity for every state pseudo on every element.
  const stateOracle = [];
  for (const pseudo of Object.keys(VQ1_PSEUDO_BITS)) {
    if (pseudo === 'lang' || pseudo === 'dir') continue;
    const selector = `:${pseudo}`;
    for (const el of all) stateOracle.push({ selector, el, matches: matchesElement(el, selector) });
  }
  // collectElements / collectMatchingElements oracle (document, element, template, fragment).
  const tpl = doc.getElementById('tpl');
  const collectRoots = [
    [doc, true],
    [doc.documentElement, true],
    [doc.getElementById('root'), false],
    [doc.getElementById('list'), true],
    [tpl, false],
    [tpl.content, false],
  ];
  const collectOracle = collectRoots.map(([root, includeRoot]) => ({
    root,
    includeRoot,
    all: collectElements(root, includeRoot),
    lis: collectMatchingElements(root, includeRoot, (e) => e._tagLower === 'li'),
    injected: collectMatchingElements(root, includeRoot, (e) => e.id.startsWith('in-')),
    allPred: collectMatchingElements(root, includeRoot, () => true),
    nonePred: collectMatchingElements(root, includeRoot, () => false),
  }));
  const byTagOracle = doc.getElementsByTagName('li');
  const byClassOracle = doc.getElementsByClassName('card');

  const counts = { queries: 0, parses: 0, inputEnsures: 0 };
  doc.setQueryCoreProvider(wrapExports(exports, counts));

  for (const entry of oracle) {
    if ('matches' in entry) {
      assert.equal(matchesElement(entry.el, entry.selector), entry.matches,
        `matchesElement(${entry.selector}) on #${entry.el.id}`);
      assert.strictEqual(closestMatch(entry.el, entry.selector), entry.closest,
        `closestMatch(${entry.selector}) from #${entry.el.id}`);
      assert.equal(entry.el.matches(entry.selector), entry.matches,
        `el.matches(${entry.selector}) on #${entry.el.id}`);
    } else {
      assert.strictEqual(entry.el.closest(entry.selector), entry.domClosest,
        `el.closest(${entry.selector}) from #${entry.el.id}`);
    }
  }
  for (const entry of stateOracle) {
    assert.equal(matchesElement(entry.el, entry.selector), entry.matches,
      `state matches(${entry.selector}) on #${entry.el.id}`);
  }
  for (const entry of oracleSub) {
    if ('all' in entry) {
      const got = [...entry.el.querySelectorAll(entry.selector)];
      assertSameNodes(got, entry.all, `#${entry.el.id}.querySelectorAll(${entry.selector})`);
    } else {
      assert.strictEqual(entry.el.querySelector(entry.selector), entry.one,
        `#${entry.el.id}.querySelector(${entry.selector})`);
    }
  }
  for (const entry of collectOracle) {
    assertSameNodes(collectElements(entry.root, entry.includeRoot), entry.all,
      `collectElements(includeRoot=${entry.includeRoot})`);
    assertSameNodes(collectMatchingElements(entry.root, entry.includeRoot, (e) => e._tagLower === 'li'), entry.lis,
      `collectMatchingElements(li)`);
    assertSameNodes(collectMatchingElements(entry.root, entry.includeRoot, (e) => e.id.startsWith('in-')), entry.injected,
      `collectMatchingElements(in-*)`);
    assertSameNodes(collectMatchingElements(entry.root, entry.includeRoot, () => true), entry.allPred,
      `collectMatchingElements(always)`);
    assertSameNodes(collectMatchingElements(entry.root, entry.includeRoot, () => false), entry.nonePred,
      `collectMatchingElements(never)`);
  }
  assertSameNodes([...doc.getElementsByTagName('li')], [...byTagOracle], 'getElementsByTagName(li)');
  assertSameNodes([...doc.getElementsByClassName('card')], [...byClassOracle], 'getElementsByClassName(card)');
  assert.ok(counts.queries > 0, 'kernel query export was exercised by element/collect paths');
});

test('M451 template inertness, fragment scope and :scope binding parity', async () => {
  const exports = await instantiateQueryKernel();
  const doc = buildDoc();
  const tpl = doc.getElementById('tpl');
  const frag = tpl.content;
  const inTpl = tpl.querySelector('span');
  assert.ok(inTpl);
  const root = doc.getElementById('root');
  const body = doc.body;
  const html = doc.documentElement;
  const other = doc.getElementById('note');
  const checks = [];
  const selectors = ['span', ':scope', ':scope > span', ':root', '.tpl', ':has(.tpl)', ':has(#in-tpl)'];
  for (const sel of selectors) {
    checks.push({ kind: 'docAll', sel, expected: [...doc.querySelectorAll(sel)] });
    checks.push({ kind: 'docOne', sel, expected: doc.querySelector(sel) });
    checks.push({ kind: 'fragAll', sel, expected: [...frag.querySelectorAll(sel)] });
    checks.push({ kind: 'fragOne', sel, expected: frag.querySelector(sel) });
    checks.push({ kind: 'tplAll', sel, expected: [...tpl.querySelectorAll(sel)] });
    checks.push({ kind: 'tplOne', sel, expected: tpl.querySelector(sel) });
    checks.push({ kind: 'rootAll', sel, expected: [...root.querySelectorAll(sel)] });
    checks.push({ kind: 'bodyAll', sel, expected: [...body.querySelectorAll(sel)] });
  }
  checks.push({ kind: 'match', sel: ':scope', el: html, expected: matchesElement(html, ':scope') });
  checks.push({ kind: 'match', sel: ':scope', el: body, expected: matchesElement(body, ':scope') });
  checks.push({ kind: 'match', sel: ':scope', el: root, expected: matchesElement(root, ':scope') });
  checks.push({ kind: 'match', sel: ':scope', el: inTpl, expected: matchesElement(inTpl, ':scope') });
  checks.push({ kind: 'match', sel: 'template span', el: inTpl, expected: matchesElement(inTpl, 'template span') });
  checks.push({ kind: 'match', sel: ':root', el: html, expected: matchesElement(html, ':root') });
  checks.push({ kind: 'match', sel: ':root', el: body, expected: matchesElement(body, ':root') });
  checks.push({ kind: 'match', sel: ':scope', el: html, scope: null, expected: matchesElement(html, ':scope', null) });
  checks.push({ kind: 'match', sel: ':scope', el: body, scope: null, expected: matchesElement(body, ':scope', null) });
  checks.push({ kind: 'match', sel: ':scope', el: root, scope: other, expected: matchesElement(root, ':scope', other) });
  checks.push({ kind: 'closest', sel: ':scope', el: root, expected: closestMatch(root, ':scope') });
  checks.push({ kind: 'closest', sel: 'template', el: inTpl, expected: closestMatch(inTpl, 'template') });
  checks.push({ kind: 'closest', sel: 'div', el: inTpl, expected: closestMatch(inTpl, 'div') });

  const counts = { queries: 0, parses: 0, inputEnsures: 0 };
  doc.setQueryCoreProvider(wrapExports(exports, counts));
  for (const check of checks) {
    if (check.kind === 'docAll') assertSameNodes([...doc.querySelectorAll(check.sel)], check.expected, `docAll(${check.sel})`);
    else if (check.kind === 'docOne') assert.strictEqual(doc.querySelector(check.sel), check.expected, `docOne(${check.sel})`);
    else if (check.kind === 'fragAll') assertSameNodes([...frag.querySelectorAll(check.sel)], check.expected, `fragAll(${check.sel})`);
    else if (check.kind === 'fragOne') assert.strictEqual(frag.querySelector(check.sel), check.expected, `fragOne(${check.sel})`);
    else if (check.kind === 'tplAll') assertSameNodes([...tpl.querySelectorAll(check.sel)], check.expected, `tplAll(${check.sel})`);
    else if (check.kind === 'tplOne') assert.strictEqual(tpl.querySelector(check.sel), check.expected, `tplOne(${check.sel})`);
    else if (check.kind === 'rootAll') assertSameNodes([...root.querySelectorAll(check.sel)], check.expected, `rootAll(${check.sel})`);
    else if (check.kind === 'bodyAll') assertSameNodes([...body.querySelectorAll(check.sel)], check.expected, `bodyAll(${check.sel})`);
    else if (check.kind === 'match') {
      assert.equal(matchesElement(check.el, check.sel, check.scope), check.expected,
        `matches(${check.sel}) on #${check.el.id}`);
    } else if (check.kind === 'closest') {
      assert.strictEqual(closestMatch(check.el, check.sel), check.expected, `closestMatch(${check.sel})`);
    }
  }
  assert.ok(counts.queries > 0);
});

test('M451 SelectorSyntaxError semantics are preserved with the kernel injected', async () => {
  const exports = await instantiateQueryKernel();
  const doc = buildDoc();
  const counts = { queries: 0, parses: 0, inputEnsures: 0 };
  doc.setQueryCoreProvider(wrapExports(exports, counts));
  const root = doc.getElementById('root');
  const li = doc.getElementById('a');
  const invalid = ['', '   ', '>>', 'div >', 'div:is()', 'div:not()', '[a=]', ':nth-child()',
    ':has()', 'div:not(.a,)', 'div:has(>)', ':dir(foo)', '#', '.', 'div::before(', 'div:first-child()'];
  for (const sel of invalid) {
    const isSelectorError = (err) => err instanceof SelectorSyntaxError
      && err.code === 'ERR_SELECTOR_SYNTAX' && err.name === 'SelectorSyntaxError';
    assert.throws(() => doc.querySelector(sel), isSelectorError, `doc.querySelector(${JSON.stringify(sel)})`);
    assert.throws(() => doc.querySelectorAll(sel), isSelectorError, `doc.querySelectorAll(${JSON.stringify(sel)})`);
    assert.throws(() => root.querySelector(sel), isSelectorError, `el.querySelector(${JSON.stringify(sel)})`);
    assert.throws(() => li.matches(sel), isSelectorError, `el.matches(${JSON.stringify(sel)})`);
    assert.throws(() => li.closest(sel), isSelectorError, `el.closest(${JSON.stringify(sel)})`);
    assert.throws(() => matchesElement({ nodeType: 3 }, sel), isSelectorError,
      `matchesElement(non-element, ${JSON.stringify(sel)})`);
    assert.throws(() => closestMatch(li, sel), isSelectorError, `closestMatch(${JSON.stringify(sel)})`);
  }
  // Non-element matchesElement with a valid selector still returns false.
  assert.equal(matchesElement({ nodeType: 3 }, 'div'), false);
  // Symbol selector still throws SelectorSyntaxError.
  assert.throws(() => doc.querySelector(Symbol('x')), SelectorSyntaxError);
  // Unsupported-but-legal pseudos stay non-matching (no throw, no kernel error).
  assert.equal(doc.querySelector('div:unknown-pseudo'), null);
  assert.deepEqual([...doc.querySelectorAll('div:unknown-pseudo')], []);
  // Unpaired surrogate in an id selector is unrepresentable in the kernel
  // parser and fails closed with QueryCoreAdapterError (M533 kernel-first).
  assert.throws(
    () => doc.querySelector('#\uD800'),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED,
  );
});

test('M451 feature-detect fallback, foreign shapes and fail-closed wrong ABI', async () => {
  const exports = await instantiateQueryKernel();
  const doc = buildDoc();
  const root = doc.getElementById('root');
  const li = doc.getElementById('a');
  const probe = () => ({
    all: [...doc.querySelectorAll('li.card, #note')],
    one: doc.querySelector('li.card'),
    match: li.matches('ul > li.card'),
    closest: li.closest('div'),
    collect: collectElements(doc.getElementById('list'), false),
  });
  const oracle = probe();

  // Absent provider => JS oracle path.
  assert.deepEqual(probe(), oracle);

  // Partial core surface (no selector-query namespace) => adapter null, JS fallback.
  doc.setQueryCoreProvider({ air_style_input_ensure: exports.air_style_input_ensure });
  assert.equal(resolveQueryCoreAdapter(doc), null);
  assert.deepEqual(probe(), oracle);

  // Provider returning null / throwing => JS fallback.
  doc.setQueryCoreProvider(() => null);
  assert.deepEqual(probe(), oracle);
  doc.setQueryCoreProvider(() => { throw new Error('core not ready'); });
  const isProviderThrow = (err) => err instanceof Error && err.message === 'core not ready';
  assert.throws(() => doc.querySelector('li.card'), isProviderThrow);
  assert.throws(() => doc.querySelectorAll('li.card'), isProviderThrow);

  // Present but wrong ABI => fail closed with typed error (and cached error rethrows).
  const wrongAbi = wrapExports(exports, { queries: 0, parses: 0, inputEnsures: 0 });
  wrongAbi.air_style_selector_query_abi_version = () => 7;
  doc.setQueryCoreProvider(wrongAbi);
  const isAbiError = (err) => err instanceof QueryCoreAdapterError
    && err.code === QUERY_CORE_ADAPTER_ERROR.QUERY_ABI_VERSION_MISMATCH;
  assert.throws(() => doc.querySelector('li.card'), isAbiError);
  assert.throws(() => doc.querySelector('li.card'), isAbiError);
  assert.throws(() => root.querySelectorAll('li'), isAbiError);
  assert.throws(() => li.matches('li.card'), isAbiError);

  // Foreign-shape child: with no provider the JS oracle runs; with a valid
  // kernel bound the snapshot encoder fails closed with typed
  // QueryCoreAdapterError(INVALID_ARGUMENT) instead of falling back (M533).
  const host = doc.getElementById('deep');
  const fakeChild = { nodeType: 1, parentNode: host, childNodes: [] };
  host.childNodes.push(fakeChild);
  doc.setQueryCoreProvider(null);
  const oracleWithFakeAll = [...host.querySelectorAll('*')];
  const oracleWithFakeOne = host.querySelector('span.card');
  doc.setQueryCoreProvider(exports);
  const isForeignShape = (err) => err instanceof QueryCoreAdapterError
    && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_ARGUMENT;
  assert.throws(() => host.querySelectorAll('*'), isForeignShape, 'foreign child querySelectorAll fails closed');
  assert.throws(() => host.querySelector('span.card'), isForeignShape, 'foreign child querySelector fails closed');
  doc.setQueryCoreProvider(null);
  assertSameNodes([...host.querySelectorAll('*')], oracleWithFakeAll, 'oracle path unchanged');
  assert.strictEqual(host.querySelector('span.card'), oracleWithFakeOne, 'oracle path unchanged');
  host.childNodes.pop();
});

test('M451 module-level provider fallback and document provider precedence', async () => {
  const exports = await instantiateQueryKernel();
  const doc = buildDoc();
  const oracle = [...doc.querySelectorAll('li.card')].map((e) => e.id);

  const moduleCounts = { queries: 0, parses: 0, inputEnsures: 0 };
  const docCounts = { queries: 0, parses: 0, inputEnsures: 0 };
  setQueryKernelProvider(wrapExports(exports, moduleCounts));
  assert.deepEqual([...doc.querySelectorAll('li.card')].map((e) => e.id), oracle);
  assert.ok(moduleCounts.queries > 0, 'module provider used when document has no provider');

  const beforeModule = moduleCounts.queries;
  doc.setQueryCoreProvider(wrapExports(exports, docCounts));
  assert.deepEqual([...doc.querySelectorAll('li.card')].map((e) => e.id), oracle);
  assert.ok(docCounts.queries > 0, 'document provider used');
  assert.equal(moduleCounts.queries, beforeModule, 'document provider takes precedence over module provider');

  // Detached element queries (ownerDocument has provider cleared) use module provider.
  doc.setQueryCoreProvider(null);
  const detached = doc.createElement('ul');
  const item = doc.createElement('li');
  item.id = 'det';
  item.className = 'card';
  detached.appendChild(item);
  const before = moduleCounts.queries;
  assert.deepEqual([...detached.querySelectorAll('li.card')].map((e) => e.id), ['det']);
  assert.ok(moduleCounts.queries > before, 'detached element uses module provider fallback');
  setQueryKernelProvider(null);
  assert.deepEqual([...detached.querySelectorAll('li.card')].map((e) => e.id), ['det']);
});

test('M451 omitted includeRoot on an element root follows JS truthiness in kernel path', async () => {
  const exports = await instantiateQueryKernel();
  const doc = buildDoc();
  const d = doc.getElementById('root');
  const oracle = {
    rootOmitted: [...queryAll(d, 'div.wrap')],
    rootFalsy: [...queryAll(d, 'div.wrap', 0)],
    rootNull: [...queryAll(d, 'div.wrap', null)],
    rootEmpty: [...queryAll(d, 'div.wrap', '')],
    rootTruthy: [...queryAll(d, 'div.wrap', 1)],
    rootTrue: [...queryAll(d, 'div.wrap', true)],
    oneOmitted: queryOne(d, 'div.wrap'),
    oneFalsy: queryOne(d, 'div.wrap', 0),
    oneTrue: queryOne(d, 'div.wrap', true),
    collectOmitted: collectElements(d),
    collectTruthy: collectElements(d, true),
    matchingOmitted: collectMatchingElements(d, undefined, () => true),
    allDivs: [...queryAll(d, 'div')],
    allDivsTruthy: [...queryAll(d, 'div', true)],
  };
  assert.deepEqual(oracle.rootOmitted, [], 'oracle excludes root when includeRoot omitted');
  assert.deepEqual(oracle.rootFalsy, []);
  assert.deepEqual(oracle.rootNull, []);
  assert.deepEqual(oracle.rootEmpty, []);
  assertSameNodes(oracle.rootTruthy, [d], 'oracle truthy includes root');
  assertSameNodes(oracle.rootTrue, [d], 'oracle true includes root');
  assert.strictEqual(oracle.oneOmitted, null);
  assert.strictEqual(oracle.oneFalsy, null);
  assert.strictEqual(oracle.oneTrue, d);
  assert.ok(oracle.collectOmitted.length > 0 && !oracle.collectOmitted.includes(d), 'oracle collect excludes root');
  assert.ok(oracle.collectTruthy.includes(d), 'oracle collect truthy includes root');
  assert.ok(oracle.matchingOmitted.length > 0 && !oracle.matchingOmitted.includes(d));
  assert.ok(oracle.allDivs.length > 0);

  const counts = { queries: 0, parses: 0, inputEnsures: 0 };
  doc.setQueryCoreProvider(wrapExports(exports, counts));
  assertSameNodes([...queryAll(d, 'div.wrap')], oracle.rootOmitted, 'queryAll omitted includeRoot');
  assertSameNodes([...queryAll(d, 'div.wrap', 0)], oracle.rootFalsy, 'queryAll falsy 0');
  assertSameNodes([...queryAll(d, 'div.wrap', null)], oracle.rootNull, 'queryAll null');
  assertSameNodes([...queryAll(d, 'div.wrap', '')], oracle.rootEmpty, 'queryAll empty');
  assertSameNodes([...queryAll(d, 'div.wrap', 1)], oracle.rootTruthy, 'queryAll truthy 1');
  assertSameNodes([...queryAll(d, 'div.wrap', true)], oracle.rootTrue, 'queryAll true');
  assert.strictEqual(queryOne(d, 'div.wrap'), oracle.oneOmitted, 'queryOne omitted');
  assert.strictEqual(queryOne(d, 'div.wrap', 0), oracle.oneFalsy, 'queryOne falsy');
  assert.strictEqual(queryOne(d, 'div.wrap', true), oracle.oneTrue, 'queryOne truthy');
  assertSameNodes(collectElements(d), oracle.collectOmitted, 'collectElements omitted');
  assertSameNodes(collectElements(d, true), oracle.collectTruthy, 'collectElements truthy');
  assertSameNodes(collectMatchingElements(d, undefined, () => true), oracle.matchingOmitted, 'collectMatchingElements omitted');
  assertSameNodes([...queryAll(d, 'div')], oracle.allDivs, 'queryAll div omitted');
  assertSameNodes([...queryAll(d, 'div', true)], oracle.allDivsTruthy, 'queryAll div truthy');
  assert.ok(counts.queries > 0, 'kernel path exercised');
});

test('M451 non-object scopeRoot follows JS :scope identity semantics in kernel path', async () => {
  const exports = await instantiateQueryKernel();
  const doc = buildDoc();
  const html = doc.documentElement;
  const body = doc.body;
  const root = doc.getElementById('root');
  const oracle = [
    { el: html, scope: 'x', expected: matchesElement(html, ':scope', 'x') },
    { el: body, scope: 'x', expected: matchesElement(body, ':scope', 'x') },
    { el: html, scope: 1, expected: matchesElement(html, ':scope', 1) },
    { el: html, scope: true, expected: matchesElement(html, ':scope', true) },
    { el: html, scope: null, expected: matchesElement(html, ':scope', null) },
    { el: body, scope: null, expected: matchesElement(body, ':scope', null) },
    { el: html, scope: 0, expected: matchesElement(html, ':scope', 0) },
    { el: html, scope: '', expected: matchesElement(html, ':scope', '') },
    { el: root, scope: body, expected: matchesElement(root, ':scope', body) },
    { el: root, scope: root, expected: matchesElement(root, ':scope', root) },
  ];
  assert.equal(oracle[0].expected, false, 'oracle: truthy non-object scope never matches :scope');
  assert.equal(oracle[1].expected, false);
  assert.equal(oracle[4].expected, true, 'oracle: falsy scopeRoot falls back to documentElement');
  assert.equal(oracle[5].expected, false);
  assert.equal(oracle[6].expected, true);
  assert.equal(oracle[7].expected, true);
  assert.equal(oracle[9].expected, true);

  doc.setQueryCoreProvider(exports);
  for (const entry of oracle) {
    assert.equal(
      matchesElement(entry.el, ':scope', entry.scope),
      entry.expected,
      `matchesElement(#${entry.el.id}, ':scope', ${entry.scope && entry.scope.id ? '#' + entry.scope.id : String(entry.scope)})`,
    );
  }
  // queryAll's third argument is includeRoot (not scopeRoot): with a truthy
  // includeRoot the element root itself matches :scope; omitted/falsy excludes it.
  assert.deepEqual([...queryAll(html, ':scope')], []);
  assert.deepEqual([...queryAll(html, ':scope', true)], [html]);
});
