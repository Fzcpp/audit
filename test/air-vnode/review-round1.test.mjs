import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { VElement, VFragment } from '../../src/air-vnode/nodes.mjs';
import { VEvent, setEventListenerErrorHandler } from '../../src/air-vnode/events.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { parseHtmlFragment } from '../../src/air-vnode/html-parser.mjs';
import { SelectorSyntaxError } from '../../src/air-vnode/query.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

// ---------------- P1-1: onDirtyBatch delivery contract ----------------

test('P1-1 onDirtyBatch receives merged batch on flushDirtyBatch and never re-enters synchronously', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  d.flushDirtyBatch({ notify: false });
  const seen = [];
  let depth = 0;
  let maxDepth = 0;
  let reentrantResult = null;
  const off = d.onDirtyBatch((batch) => {
    depth++;
    maxDepth = Math.max(maxDepth, depth);
    seen.push(batch);
    if (seen.length === 1) {
      el.id = 'in-cb';
      reentrantResult = d.flushDirtyBatch();
      assert.equal(seen.length, 1, 're-entrant flush must not invoke subscriber again');
    }
    depth--;
  });
  el.setAttribute('data-a', '1');
  el.classList.add('x');
  const batch = d.flushDirtyBatch();
  assert.equal(seen.length, 1);
  assert.equal(maxDepth, 1);
  assert.deepEqual(reentrantResult, []);
  assert.equal(batch.length, 1);
  assert.equal(batch[0].node, el);
  assert.ok((batch[0].mask & DIRTY.ATTR) !== 0);
  assert.ok((batch[0].mask & DIRTY.CLASS) !== 0);
  // The mutation made inside the callback stays queued for the next batch.
  assert.equal(d.hasPendingDirty(), true);
  assert.equal(d.dirtyPendingCount, 1);
  const batch2 = d.flushDirtyBatch();
  assert.equal(batch2.length, 1);
  assert.equal(batch2[0].node, el);
  assert.ok((batch2[0].mask & DIRTY.ATTR) !== 0);
  assert.equal(seen.length, 2);
  assert.equal(maxDepth, 1);
  assert.equal(d.hasPendingDirty(), false);
  off();
  el.classList.add('after-off');
  d.flushDirtyBatch();
  assert.equal(seen.length, 2);
});

test('P1-1 flushDirtyBatch({notify:false}) pulls without notifying subscribers; deliverDirtyBatch notifies', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  d.flushDirtyBatch({ notify: false });
  const seen = [];
  d.onDirtyBatch((b) => seen.push(b));
  el.setAttribute('a', '1');
  const pulled = d.flushDirtyBatch({ notify: false });
  assert.equal(pulled.length, 1);
  assert.equal(seen.length, 0);
  el.setAttribute('b', '2');
  const delivered = d.deliverDirtyBatch();
  assert.equal(delivered.length, 1);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], delivered);
  assert.deepEqual(d.notifyDirtySubscribers(), []);
  assert.equal(seen.length, 1);
});

test('P1-1 injected frame scheduler auto-delivers per frame; callback mutations go to next frame', () => {
  const frames = [];
  const scheduler = { requestFrame(cb) { frames.push(cb); return frames.length; } };
  const d = createVirtualDocument(null, { frameScheduler: scheduler });
  const el = d.createElement('div');
  d.body.appendChild(el);
  d.flushDirtyBatch({ notify: false });
  const seen = [];
  d.onDirtyBatch((batch) => {
    seen.push(batch);
    if (seen.length === 1) el.className = 'from-cb';
  });
  el.setAttribute('data-a', '1');
  el.setAttribute('data-b', '2');
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].length, 1);
  assert.equal(seen[0][0].node, el);
  assert.ok((seen[0][0].mask & DIRTY.ATTR) !== 0);
  // Change made inside the callback is delivered on the next scheduled frame.
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(seen.length, 2);
  assert.equal(seen[1].length, 1);
  assert.equal(seen[1][0].node, el);
  assert.ok((seen[1][0].mask & DIRTY.CLASS) !== 0);
  assert.equal(frames.length, 0);
  assert.equal(d.hasPendingDirty(), false);
});

test('P1-1 defaultView.requestAnimationFrame is used as scheduler when present', () => {
  const frames = [];
  const view = { requestAnimationFrame(cb) { frames.push(cb); return 1; } };
  const d = createVirtualDocument(view);
  const el = d.createElement('div');
  d.body.appendChild(el);
  d.flushDirtyBatch({ notify: false });
  const seen = [];
  d.onDirtyBatch((b) => seen.push(b));
  el.setAttribute('x', '1');
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0].node, el);
});

test('P1-1 setPlatform({requestFrame}) enables frame delivery after subscription', () => {
  const frames = [];
  const d = createVirtualDocument();
  d.setPlatform({ requestFrame: (cb) => frames.push(cb) });
  const el = d.createElement('div');
  d.body.appendChild(el);
  d.flushDirtyBatch({ notify: false });
  const seen = [];
  d.onDirtyBatch((b) => seen.push(b));
  el.setAttribute('k', 'v');
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(seen.length, 1);
});

// ---------------- P1-2: attributes Map + style sync ----------------

test('P1-2 attributes is a Map and agrees with getAttribute/hasAttribute/getAttributeNames', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  el.id = 'x';
  el.setAttribute('data-a', '1');
  const attrs = el.attributes;
  assert.ok(attrs instanceof Map);
  assert.equal(attrs.get('id'), 'x');
  assert.equal(attrs.get('data-a'), '1');
  assert.equal(attrs.size, 2);
  assert.deepEqual([...attrs], [['id', 'x'], ['data-a', '1']]);
  el.style.setProperty('background-color', 'rgb(1,2,3)');
  const styleText = 'background-color: rgb(1,2,3)';
  assert.equal(el.getAttribute('style'), styleText);
  assert.equal(el.hasAttribute('style'), true);
  assert.equal(el._attrs.get('style'), styleText);
  assert.ok(el.getAttributeNames().includes('style'));
  assert.equal(el.attributes.get('style'), styleText);
  assert.equal(el.attributes.size, 3);
  assert.equal(d.querySelectorAll('[style]').length, 1);
  assert.equal(d.querySelector('[style]'), el);
  assert.ok(el.outerHTML.includes(`style="${styleText}"`));
  assert.equal(JSON.stringify(el.attributesList().find((a) => a.name === 'style')), JSON.stringify({ name: 'style', value: styleText }));
});

test('P1-2 setAttribute(style) then style.setProperty keeps one source of truth', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  el.setAttribute('style', 'color: red');
  el.style.setProperty('font-size', '14px');
  const expected = 'color: red; font-size: 14px';
  assert.equal(el._attrs.get('style'), expected);
  assert.equal(el.getAttribute('style'), expected);
  assert.equal(el.hasAttribute('style'), true);
  assert.equal(el.style.color, 'red');
  assert.equal(el.style.fontSize, '14px');
  assert.deepEqual(el.getAttributeNames(), ['style']);
  assert.ok(el.outerHTML.includes(`style="${expected}"`));
  assert.equal(d.querySelectorAll('[style]').length, 1);
  // Removing the last declaration keeps style="" present (browser semantics).
  el.style.removeProperty('color');
  el.style.removeProperty('font-size');
  assert.equal(el.hasAttribute('style'), true);
  assert.equal(el.getAttribute('style'), '');
  el.style.color = 'blue';
  assert.equal(el.getAttribute('style'), 'color: blue');
  assert.ok(el.outerHTML.includes('style="color: blue"'));
  // removeAttribute clears both the attribute and the declarations.
  el.removeAttribute('style');
  assert.equal(el.hasAttribute('style'), false);
  assert.equal(el.getAttribute('style'), null);
  assert.equal(el.style.color, '');
  assert.deepEqual(el.getAttributeNames(), []);
  assert.equal(d.querySelectorAll('[style]').length, 0);
  // normalized attribute serialization stays consistent with cssText
  el.setAttribute('style', 'color:red;');
  assert.equal(el.getAttribute('style'), 'color: red');
  assert.equal(el.style.color, 'red');
});

test('P1-2 style mutations enqueue one merged record, same-value writes emit nothing', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  d.flushDirtyBatch({ notify: false });
  el.style.color = 'red';
  let batch = d.flushDirtyBatch({ notify: false });
  assert.equal(batch.length, 1);
  assert.equal(batch[0].node, el);
  assert.ok((batch[0].mask & DIRTY.STYLE) !== 0);
  el.style.color = 'red';
  assert.equal(d.dirtyPendingCount, 0);
  el.style.cssText = 'color: red';
  assert.equal(d.dirtyPendingCount, 0);
  el.setAttribute('style', 'color: green; margin: 0');
  batch = d.flushDirtyBatch({ notify: false });
  assert.equal(batch.length, 1);
  el.style.setProperty('margin-top', '4px');
  batch = d.flushDirtyBatch({ notify: false });
  assert.equal(batch.length, 1);
  assert.ok((batch[0].mask & DIRTY.STYLE) !== 0);
});

test('P1-2 className="" and classList.remove(last) keep class attribute present', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  el.className = 'a';
  el.className = '';
  assert.equal(el.hasAttribute('class'), true);
  assert.equal(el.getAttribute('class'), '');
  assert.equal(el.className, '');
  assert.equal(el._attrs.get('class'), '');
  assert.ok(el.outerHTML.includes('class=""'));
  el.classList.add('one');
  assert.equal(el.getAttribute('class'), 'one');
  el.classList.remove('one');
  assert.equal(el.hasAttribute('class'), true);
  assert.equal(el.getAttribute('class'), '');
  el.removeAttribute('class');
  assert.equal(el.hasAttribute('class'), false);
  assert.equal(el.className, '');
});

// ---------------- P1-3: HTML parser ----------------

test('P1-3 script/style close only on real end-tag boundaries', () => {
  const frag = parseHtmlFragment('<script>const s = "</scriptx>";</script><p id="ok">after</p>');
  assert.equal(frag.childNodes.length, 2);
  assert.equal(frag.childNodes[0].tagName, 'SCRIPT');
  assert.equal(frag.childNodes[0].textContent, 'const s = "</scriptx>";');
  assert.equal(frag.childNodes[1].tagName, 'P');
  assert.equal(frag.childNodes[1].getAttribute('id'), 'ok');

  const frag2 = parseHtmlFragment('<script>a</script ><b>x</b>');
  assert.equal(frag2.childNodes[0].textContent, 'a');
  assert.equal(frag2.childNodes[1].tagName, 'B');

  const frag3 = parseHtmlFragment('<script>a</script/><b>y</b>');
  assert.equal(frag3.childNodes[0].textContent, 'a');
  assert.equal(frag3.childNodes[1].tagName, 'B');

  const src = 'var r = /<\\/script/i; var b = "</scriptfoo>"; var c = 1;';
  const frag4 = parseHtmlFragment(`<script>${src}</script><i>z</i>`);
  assert.equal(frag4.childNodes[0].textContent, src);
  assert.equal(frag4.childNodes[1].tagName, 'I');

  const css = '.a::after{content:"</stylex>"}';
  const frag5 = parseHtmlFragment(`<style>${css}</style><div id="d"></div>`);
  assert.equal(frag5.childNodes[0].textContent, css);
  assert.equal(frag5.childNodes[1].getAttribute('id'), 'd');
});

test('P1-3 textarea/title decode entities without parsing tags; script/style stay raw', () => {
  const frag = parseHtmlFragment('<textarea>&lt;b&gt;&amp;</textarea><title>A &amp; B</title><script>&lt;b&gt;</script><style>&amp;</style>');
  const [ta, title, script, style] = frag.childNodes;
  assert.equal(ta.tagName, 'TEXTAREA');
  assert.equal(ta.textContent, '<b>&');
  assert.equal(ta.childNodes.length, 1);
  assert.equal(title.textContent, 'A & B');
  assert.equal(script.textContent, '&lt;b&gt;');
  assert.equal(style.textContent, '&amp;');
  const frag2 = parseHtmlFragment('<textarea><b>x</b></textarea>');
  assert.equal(frag2.childNodes[0].textContent, '<b>x</b>');
  assert.equal(frag2.childNodes[0].childNodes.length, 1);
});

test('P1-3 textarea/title round-trip escapes RCDATA text when serializing', () => {
  const d = createVirtualDocument();
  const host = d.createElement('div');
  host.innerHTML = '<textarea>&lt;b&gt;&amp;</textarea><title>A &amp; B</title>';
  assert.equal(host.innerHTML, '<textarea>&lt;b&gt;&amp;</textarea><title>A &amp; B</title>');
  const reparsed = parseHtmlFragment(host.innerHTML);
  assert.equal(reparsed.childNodes[0].textContent, '<b>&');
  assert.equal(reparsed.childNodes[1].textContent, 'A & B');
});

test('P1-3 SVG camelCase attributes survive innerHTML/setAttribute/serialization', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  el.innerHTML = '<svg viewBox="0 0 24 24" fill="none" preserveAspectRatio="xMidYMid meet">'
    + '<defs><linearGradient id="g" gradientUnits="userSpaceOnUse" gradientTransform="rotate(45)">'
    + '<stop offset="0%" stop-color="#fff"/></linearGradient></defs>'
    + '<clipPath id="c" clipPathUnits="objectBoundingBox"><path d="M8 5v14l11-7z"/></clipPath>'
    + '</svg>';
  const svg = el.firstChild;
  assert.equal(svg.tagName, 'svg');
  assert.equal(svg.getAttribute('viewBox'), '0 0 24 24');
  assert.equal(svg.getAttribute('viewbox'), '0 0 24 24');
  assert.equal(svg.getAttribute('preserveAspectRatio'), 'xMidYMid meet');
  assert.ok(svg.getAttributeNames().includes('viewBox'));
  assert.equal(svg.getAttributeNames().includes('viewbox'), false);
  const grad = el.querySelector('#g');
  assert.equal(grad.getAttribute('gradientUnits'), 'userSpaceOnUse');
  assert.equal(grad.getAttribute('gradientTransform'), 'rotate(45)');
  const clip = el.querySelector('#c');
  assert.equal(clip.getAttribute('clipPathUnits'), 'objectBoundingBox');
  const html = el.innerHTML;
  assert.ok(html.includes('viewBox="0 0 24 24"'));
  assert.ok(html.includes('preserveAspectRatio="xMidYMid meet"'));
  assert.ok(html.includes('gradientUnits="userSpaceOnUse"'));
  assert.ok(html.includes('gradientTransform="rotate(45)"'));
  assert.ok(html.includes('clipPathUnits="objectBoundingBox"'));
  assert.equal(html.includes('viewbox='), false);
  svg.setAttribute('viewBox', '0 0 10 10');
  assert.equal(svg.getAttribute('viewBox'), '0 0 10 10');
  assert.equal(svg._attrs.get('viewBox'), '0 0 10 10');
  assert.equal(el.querySelector('path').getAttribute('d'), 'M8 5v14l11-7z');
  // SVG attributes set before attaching to an <svg> parent still canonicalize via ancestor.
  const path = d.createElement('path');
  svg.appendChild(path);
  path.setAttribute('pathLength', '12');
  assert.equal(path.getAttribute('pathLength'), '12');
  // Non-SVG elements keep lowercase HTML attribute normalization.
  const div = d.createElement('div');
  div.setAttribute('DATA-Foo', 'bar');
  assert.deepEqual(div.getAttributeNames(), ['data-foo']);
});

// ---------------- P2-1: query/matches ----------------

test('P2-1 state pseudo-classes :hover/:active/:focus/:disabled/:checked', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<button id="b1" class="btn">a</button><button id="b2" class="btn" disabled>b</button>'
    + '<input id="i1" type="checkbox" checked><a id="a1" href="#">l</a>';
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  const i1 = d.getElementById('i1');
  assert.equal(d.querySelectorAll('.btn:hover').length, 0);
  d.setPseudoState(b1, 'hover', true);
  assert.equal(b1.matches(':hover'), true);
  assert.equal(d.querySelector('.btn:hover'), b1);
  assert.equal(d.querySelectorAll(':hover').length, 1);
  d.setPseudoState(b1, 'active', true);
  assert.equal(b1.matches(':hover:active'), true);
  assert.equal(b1.matches(':active'), true);
  d.setPseudoState(b1, 'hover', false);
  assert.equal(b1.matches(':hover'), false);
  assert.equal(b1.matches(':active'), true);
  assert.equal(b2.matches(':disabled'), true);
  assert.equal(b1.matches(':enabled'), true);
  assert.equal(d.querySelector('button:disabled'), b2);
  assert.equal(d.querySelectorAll('button:not(:disabled)').length, 1);
  assert.equal(i1.matches(':checked'), true);
  assert.equal(d.querySelector('input:checked'), i1);
  d.setPseudoState(b1, 'disabled', true);
  assert.equal(b1.matches(':disabled'), true);
  assert.equal(d.querySelectorAll('button:disabled').length, 2);
  // :focus reflects activeElement
  b1.focus();
  assert.equal(b1.matches(':focus'), true);
  b1.blur();
  assert.equal(b1.matches(':focus'), false);
});

test('P2-1 :nth-child an+b forms odd/even/2n+1/3n/-n+3 and nth-last-child', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<ul><li>1</li><li>2</li><li>3</li><li>4</li><li>5</li></ul>';
  const texts = (sel) => d.querySelectorAll(sel).map((e) => e.textContent);
  assert.deepEqual(texts('li:nth-child(odd)'), ['1', '3', '5']);
  assert.deepEqual(texts('li:nth-child(even)'), ['2', '4']);
  assert.deepEqual(texts('li:nth-child(2n+1)'), ['1', '3', '5']);
  assert.deepEqual(texts('li:nth-child(2n)'), ['2', '4']);
  assert.deepEqual(texts('li:nth-child(3n)'), ['3']);
  assert.deepEqual(texts('li:nth-child(3n+2)'), ['2', '5']);
  assert.deepEqual(texts('li:nth-child(-n+3)'), ['1', '2', '3']);
  assert.deepEqual(texts('li:nth-child(2)'), ['2']);
  assert.deepEqual(texts('li:nth-last-child(2)'), ['4']);
  assert.equal(d.querySelector('li:nth-child(0)'), null);
  assert.throws(() => d.querySelector('li:nth-child(foo)'), SelectorSyntaxError);
});

test('P2-1 attribute operators ^= $= *= ~= |=', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<a id="l1" href="https://example.com/a.png" data-tags="alpha beta" hreflang="en-US">1</a>'
    + '<a id="l2" href="http://foo/b.jpg" data-tags="gamma" hreflang="en">2</a>'
    + '<a id="l3" href="mailto:x@y.z" data-tags="beta-test" hreflang="fr-CA">3</a>';
  const ids = (sel) => d.querySelectorAll(sel).map((e) => e.id);
  assert.deepEqual(ids('a[href^="https"]'), ['l1']);
  assert.deepEqual(ids('a[href$=".jpg"]'), ['l2']);
  assert.deepEqual(ids('a[href*="example"]'), ['l1']);
  assert.deepEqual(ids('a[data-tags~="beta"]'), ['l1']);
  assert.deepEqual(ids('a[data-tags~="beta-test"]'), ['l3']);
  assert.deepEqual(ids('a[data-tags*="beta"]'), ['l1', 'l3']);
  assert.deepEqual(ids('a[hreflang|="en"]'), ['l1', 'l2']);
  assert.deepEqual(ids('a[href^=""]'), []);
  assert.throws(() => d.querySelector('a[href=]'), SelectorSyntaxError);
});

test('P2-1 querySelectorAll returns array-like with item(i)', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<i>a</i><i>b</i>';
  const list = d.querySelectorAll('i');
  assert.ok(Array.isArray(list));
  assert.equal(list.item(0).textContent, 'a');
  assert.equal(list.item(1).textContent, 'b');
  assert.equal(list.item(2), null);
  assert.equal(list.item(-1), null);
  assert.equal(list.length, 2);
  assert.equal(Object.keys(list).includes('item'), false);
  assert.equal(d.getElementsByTagName('i').item(1).textContent, 'b');
});

test('P2-1 unsupported-but-valid selectors return null/[]; syntax errors throw SelectorSyntaxError', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div class="x"><span>t</span></div>';
  assert.equal(d.querySelector('div:unknown-pseudo'), null);
  // M798: :is/:where/:has/:not(list) expand now (m798-gap-fixes.test.mjs);
  // the unsupported surface keeps returning null for unknown pseudos/pseudo-elements.
  assert.equal(d.querySelector('div:is(.x)').textContent.startsWith('t'), true);
  assert.equal(d.querySelector('div:where(.x)').textContent.startsWith('t'), true);
  assert.equal(d.querySelector('div:has(span)').textContent.startsWith('t'), true);
  assert.equal(d.querySelectorAll('div:has(span)').length, 1);
  assert.equal(d.querySelector('div::before'), null);
  assert.equal(d.querySelectorAll('div::after').length, 0);
  assert.equal(d.querySelector('div:not(.x, .y)'), null);
  assert.equal(d.querySelector('.x').matches('div::before'), false);
  assert.equal(d.querySelector('.x').matches(':unknown-valid'), false);
  for (const sel of ['', '> div', 'div >', '[data-x', 'div:', 'div:nth-child()', 'div:not()', 'div[attr=]', 'div:not(span']) {
    let err = null;
    try { d.querySelector(sel); } catch (e) { err = e; }
    assert.ok(err instanceof TypeError, `expected TypeError for "${sel}"`);
    assert.ok(err instanceof SelectorSyntaxError, `expected SelectorSyntaxError for "${sel}"`);
    assert.equal(err.code, 'ERR_SELECTOR_SYNTAX');
  }
});

// ---------------- P2-2: events ----------------

test('P2-2 passive listener preventDefault is ignored', () => {
  const d = createVirtualDocument();
  const el = d.createElement('button');
  d.body.appendChild(el);
  let passiveSaw = null;
  el.addEventListener('click', (e) => {
    e.preventDefault();
    passiveSaw = e.defaultPrevented;
  }, { passive: true });
  const ev = new VEvent('click', { bubbles: true, cancelable: true });
  assert.equal(el.dispatchEvent(ev), true);
  assert.equal(passiveSaw, false);
  assert.equal(ev.defaultPrevented, false);
  const el2 = d.createElement('button');
  d.body.appendChild(el2);
  el2.addEventListener('click', (e) => e.preventDefault(), { passive: true });
  el2.addEventListener('click', (e) => e.preventDefault());
  const ev2 = new VEvent('click', { bubbles: true, cancelable: true });
  assert.equal(el2.dispatchEvent(ev2), false);
  assert.equal(ev2.defaultPrevented, true);
  // Passive flag resets after the passive listener; normal listener still works later.
  const ev3 = new VEvent('click', { bubbles: true, cancelable: true });
  assert.equal(el.dispatchEvent(ev3), true);
});

test('P2-2 AbortSignal option auto-removes listener on abort; pre-aborted never fires', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const ac = new AbortController();
  let fired = 0;
  el.addEventListener('click', () => { fired++; }, { signal: ac.signal });
  el.dispatchEvent(new VEvent('click'));
  assert.equal(fired, 1);
  ac.abort();
  el.dispatchEvent(new VEvent('click'));
  assert.equal(fired, 1);
  const pre = new AbortController();
  pre.abort();
  let preFired = 0;
  el.addEventListener('click', () => { preFired++; }, { signal: pre.signal });
  el.dispatchEvent(new VEvent('click'));
  assert.equal(preFired, 0);
  const ac2 = new AbortController();
  let removed = 0;
  const fn = () => { removed++; };
  el.addEventListener('tap', fn, { signal: ac2.signal });
  el.removeEventListener('tap', fn);
  el.dispatchEvent(new VEvent('tap'));
  ac2.abort();
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(removed, 0);
});

test('P2-2 once listener cannot re-enter itself via synchronous nested dispatch', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  let count = 0;
  el.addEventListener('ping', () => {
    count++;
    if (count < 10) el.dispatchEvent(new VEvent('ping'));
  }, { once: true });
  el.dispatchEvent(new VEvent('ping'));
  assert.equal(count, 1);
  el.dispatchEvent(new VEvent('ping'));
  assert.equal(count, 1);
});

test('P2-2 defaultView VNode participates in capture/bubble without rewriting target', () => {
  const win = new VElement('window');
  const d = createVirtualDocument(win);
  const root = d.createElement('div');
  const leaf = d.createElement('span');
  root.appendChild(leaf);
  d.body.appendChild(root);
  const seen = [];
  win.addEventListener('click', (e) => seen.push(['win-cap', e.eventPhase, e.target === leaf, e.currentTarget === win]), true);
  win.addEventListener('click', (e) => seen.push(['win-bub', e.eventPhase, e.target === leaf, e.currentTarget === win]), false);
  root.addEventListener('click', () => seen.push(['root']));
  leaf.addEventListener('click', () => seen.push(['leaf']));
  const ev = new VEvent('click', { bubbles: true, cancelable: true });
  assert.equal(leaf.dispatchEvent(ev), true);
  assert.deepEqual(seen.map((s) => s[0]), ['win-cap', 'leaf', 'root', 'win-bub']);
  assert.equal(seen[0][1], 1);
  assert.equal(seen[3][1], 3);
  assert.equal(seen[3][2], true);
  assert.equal(seen[3][3], true);
  assert.equal(ev.target, leaf);

  const seen2 = [];
  win.addEventListener('focus', () => seen2.push('win-cap'), true);
  win.addEventListener('focus', () => seen2.push('win-bub'), false);
  leaf.addEventListener('focus', () => seen2.push('leaf'));
  leaf.dispatchEvent(new VEvent('focus', { bubbles: false }));
  assert.deepEqual(seen2, ['win-cap', 'leaf']);

  const seen3 = [];
  win.addEventListener('stopme', () => seen3.push('win'), false);
  leaf.addEventListener('stopme', (e) => e.stopPropagation());
  leaf.dispatchEvent(new VEvent('stopme', { bubbles: true }));
  assert.deepEqual(seen3, []);
});

test('P2-2 host defaultView gets wrapper event with original target; respects stopPropagation and bubbles', () => {
  const received = [];
  const fakeView = {
    addEventListener() {},
    dispatchEvent(ev) { received.push(ev); return true; },
  };
  const d = createVirtualDocument(fakeView);
  const root = d.createElement('div');
  const leaf = d.createElement('span');
  root.appendChild(leaf);
  d.body.appendChild(root);
  const ev = new VEvent('click', { bubbles: true, cancelable: true });
  leaf.dispatchEvent(ev);
  assert.equal(received.length, 1);
  assert.equal(received[0].target, leaf);
  assert.equal(received[0].currentTarget, fakeView);
  assert.equal(received[0].type, 'click');
  assert.equal(ev.target, leaf);
  leaf.dispatchEvent(new VEvent('focus', { bubbles: false }));
  assert.equal(received.length, 1);
  leaf.addEventListener('blocked', (e) => e.stopPropagation());
  leaf.dispatchEvent(new VEvent('blocked', { bubbles: true }));
  assert.equal(received.length, 1);
  fakeView.dispatchEvent = (e) => { e.preventDefault(); return false; };
  const ev2 = new VEvent('cancelme', { bubbles: true, cancelable: true });
  assert.equal(leaf.dispatchEvent(ev2), false);
  assert.equal(ev2.defaultPrevented, true);
  assert.equal(ev2.target, leaf);
});

test('P2-2 listener exceptions route to injectable onError hook and do not break other listeners', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const errors = [];
  d.setEventListenerErrorHandler((err, event, target) => errors.push([err.message, event.type, target === el]));
  let secondRan = false;
  el.addEventListener('boom', () => { throw new Error('listener-boom'); });
  el.addEventListener('boom', () => { secondRan = true; });
  el.dispatchEvent(new VEvent('boom'));
  assert.equal(secondRan, true);
  assert.deepEqual(errors, [['listener-boom', 'boom', true]]);
  const seen = [];
  setEventListenerErrorHandler((err) => seen.push(err.message));
  const d2 = createVirtualDocument();
  const el2 = d2.createElement('div');
  d2.body.appendChild(el2);
  el2.addEventListener('x', () => { throw new Error('module-hook'); });
  el2.dispatchEvent(new VEvent('x'));
  setEventListenerErrorHandler(null);
  assert.deepEqual(seen, ['module-hook']);
});

// ---------------- P2-3: cross-document adoption ----------------

test('P2-3 moving nodes across VirtualDocuments adopts subtree and cleans old id index/dirty routing', () => {
  const d1 = createVirtualDocument();
  const d2 = createVirtualDocument();
  d1.body.innerHTML = '<section id="sec"><span id="inner">v</span></section>';
  const sec = d1.getElementById('sec');
  const inner = d1.getElementById('inner');
  assert.equal(sec.ownerDocument, d1);
  assert.equal(d2.getElementById('sec'), null);
  d2.body.appendChild(sec);
  assert.equal(sec.ownerDocument, d2);
  assert.equal(inner.ownerDocument, d2);
  assert.equal(d1.getElementById('sec'), null);
  assert.equal(d1.getElementById('inner'), null);
  assert.equal(d2.getElementById('sec'), sec);
  assert.equal(d2.getElementById('inner'), inner);
  d1.flushDirtyBatch({ notify: false });
  d2.flushDirtyBatch({ notify: false });
  sec.setAttribute('data-x', '1');
  inner.className = 'moved';
  assert.equal(d1.dirtyPendingCount, 0);
  assert.equal(d2.dirtyPendingCount, 2);
  const batch = d2.flushDirtyBatch({ notify: false });
  assert.deepEqual(batch.map((r) => r.node), [sec, inner]);

  const other = d2.createElement('div');
  const moved = d1.createElement('p');
  moved.id = 'p-moved';
  d1.body.appendChild(moved);
  d1.flushDirtyBatch({ notify: false });
  d2.body.insertBefore(other, d2.body.firstChild);
  d2.body.insertBefore(moved, other);
  assert.equal(moved.ownerDocument, d2);
  assert.equal(d2.getElementById('p-moved'), moved);
  assert.equal(d1.getElementById('p-moved'), null);
  d1.flushDirtyBatch({ notify: false });
  d2.flushDirtyBatch({ notify: false });
  moved.textContent = 'now-d2';
  assert.equal(d1.dirtyPendingCount, 0);
  assert.equal(d2.dirtyPendingCount, 1);
});

// ---------------- P2-4: layout provider ----------------

test('P2-4 _layoutProvider supports function/getRect/query forms and edge-only rects', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  d._layoutProvider = (node) => (node === el ? { x: 1, y: 2, width: 30, height: 40 } : null);
  let r = el.getBoundingClientRect();
  assert.deepEqual(
    { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom },
    { x: 1, y: 2, width: 30, height: 40, right: 31, bottom: 42 },
  );
  d._layoutProvider = { getRect: (node) => (node === el ? { left: 10, top: 20, right: 110, bottom: 70 } : null) };
  r = el.getBoundingClientRect();
  assert.equal(r.width, 100);
  assert.equal(r.height, 50);
  assert.equal(r.x, 10);
  assert.equal(r.y, 20);
  assert.equal(r.left, 10);
  assert.equal(r.top, 20);
  assert.equal(r.right, 110);
  assert.equal(r.bottom, 70);
  assert.equal(el.offsetWidth, 100);
  assert.equal(el.clientHeight, 50);
  assert.equal(el.offsetLeft, 10);
  assert.equal(el.offsetTop, 20);
  d._layoutProvider = { query: (node) => (node === el ? { left: 5, top: 15, right: 25, bottom: 45 } : null) };
  r = el.getBoundingClientRect();
  assert.equal(r.width, 20);
  assert.equal(r.height, 30);
  assert.equal(r.x, 5);
  assert.equal(r.y, 15);
  d._layoutProvider = () => null;
  assert.equal(el.getBoundingClientRect().width, 0);
});

// ---------------- P2-5: node/style edges ----------------

test('P2-5 bare node append/prepend/replaceChildren with strings works', () => {
  const el = new VElement('div');
  el.append('hi', new VElement('span'), '!');
  assert.equal(el.childNodes.length, 3);
  assert.equal(el.childNodes[0].nodeType, 3);
  assert.equal(el.childNodes[0].data, 'hi');
  assert.equal(el.childNodes[2].data, '!');
  assert.equal(el.textContent, 'hi!');
  el.prepend('>');
  assert.equal(el.firstChild.data, '>');
  el.replaceChildren('only');
  assert.equal(el.childNodes.length, 1);
  assert.equal(el.textContent, 'only');
  const frag = new VFragment();
  frag.append('frag-text');
  assert.equal(frag.textContent, 'frag-text');
  const d = createVirtualDocument();
  const docEl = d.createElement('div');
  docEl.append('a', 'b');
  assert.equal(docEl.firstChild.ownerDocument, d);
  assert.equal(docEl.firstChild.data, 'a');
});

test('P2-5 isConnected, element siblings, before/after/replaceWith/insertAdjacentHTML', () => {
  const d = createVirtualDocument();
  const host = d.createElement('div');
  const a = d.createElement('span'); a.id = 'a';
  const b = d.createElement('b'); b.id = 'b';
  assert.equal(host.isConnected, false);
  assert.equal(d.isConnected, true);
  host.appendChild(a);
  host.appendChild(d.createTextNode('mid'));
  host.appendChild(b);
  d.body.appendChild(host);
  assert.equal(host.isConnected, true);
  assert.equal(a.isConnected, true);
  assert.equal(a.nextElementSibling, b);
  assert.equal(a.nextSibling.nodeType, 3);
  assert.equal(b.previousElementSibling, a);
  assert.equal(a.previousElementSibling, null);
  a.after('tail');
  assert.equal(a.nextSibling.data, 'tail');
  b.before(d.createElement('i'));
  assert.equal(b.previousSibling.tagName, 'I');
  b.replaceWith(d.createElement('u'));
  assert.equal(host.querySelector('u') !== null, true);
  assert.equal(host.querySelector('b'), null);
  b.remove();
  host.insertAdjacentHTML('afterbegin', '<em>first</em>');
  host.insertAdjacentHTML('beforeend', '<em>last</em>');
  assert.equal(host.firstElementChild.tagName, 'EM');
  assert.equal(host.lastElementChild.tagName, 'EM');
  host.insertAdjacentHTML('beforebegin', '<p id="pre">pre</p>');
  host.insertAdjacentHTML('afterend', '<p id="post">post</p>');
  assert.equal(d.getElementById('pre').nextElementSibling, host);
  assert.equal(host.nextElementSibling, d.getElementById('post'));
  assert.throws(() => host.insertAdjacentHTML('bogus', '<b>x</b>'), TypeError);
  host.remove();
  assert.equal(host.isConnected, false);
  assert.equal(a.isConnected, false);
  const detached = d.createElement('div');
  assert.equal(detached.isConnected, false);
  detached.insertAdjacentHTML('beforebegin', '<p>ignored</p>');
  detached.insertAdjacentHTML('afterend', '<p>ignored</p>');
  assert.equal(detached.childNodes.length, 0);
});

test('P2-5 textContent same-value early return; VText.data setter marks dirty only on change', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  el.textContent = 'hello';
  const first = el.firstChild;
  d.flushDirtyBatch({ notify: false });
  el.textContent = 'hello';
  assert.equal(el.firstChild, first);
  assert.equal(d.dirtyPendingCount, 0);
  const t = el.firstChild;
  t.data = 'hello';
  assert.equal(d.dirtyPendingCount, 0);
  t.data = 'world';
  let batch = d.flushDirtyBatch({ notify: false });
  assert.equal(batch.length, 1);
  assert.equal(batch[0].node, t);
  assert.ok((batch[0].mask & DIRTY.TEXT) !== 0);
  assert.equal(el.textContent, 'world');
  t.nodeValue = 'world';
  assert.equal(d.dirtyPendingCount, 0);
  t.nodeValue = 'again';
  batch = d.flushDirtyBatch({ notify: false });
  assert.ok((batch[0].mask & DIRTY.TEXT) !== 0);
  const empty = d.createElement('div');
  d.body.appendChild(empty);
  d.flushDirtyBatch({ notify: false });
  empty.textContent = '';
  assert.equal(d.dirtyPendingCount, 0);
});

test('P2-5 style kebab bracket access and scrollTop/scrollLeft storage', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  el.style.fontSize = '12px';
  assert.equal(el.style['font-size'], '12px');
  assert.equal(el.style.getPropertyValue('font-size'), '12px');
  el.style['background-color'] = 'red';
  assert.equal(el.style.backgroundColor, 'red');
  assert.equal(el.getAttribute('style'), 'font-size: 12px; background-color: red');
  delete el.style['font-size'];
  assert.equal(el.style.fontSize, '');
  assert.equal(el.style['font-size'], '');
  assert.equal(el.getAttribute('style'), 'background-color: red');
  el.scrollTop = 40;
  el.scrollLeft = 25;
  assert.equal(el.scrollTop, 40);
  assert.equal(el.scrollLeft, 25);
  el.scrollTop = '15';
  assert.equal(el.scrollTop, 15);
  el.scrollTop = 'not-a-number';
  assert.equal(el.scrollTop, 0);
  d.flushDirtyBatch({ notify: false });
  assert.equal(d.hasPendingDirty(), false);
  el.scrollTop = 20;
  assert.equal(d.hasPendingDirty(), true, 'changing scrollTop marks layout dirty');
  el.scrollTop = 20;
  el.scrollTop = -0;
  assert.equal(d.dirtyPendingCount, 1, 'same-value scroll writes coalesce to a single dirty entry');
  const batch = d.flushDirtyBatch({ notify: false });
  assert.ok(batch.some((r) => r.node === el && (r.mask & 64) !== 0), 'scroll change carries DIRTY.SUBTREE');
});

// ---------------- P2-6: perf ----------------

test('P2-6 #id query fast path, selector cache and linear dirty queue merge', () => {
  const d = createVirtualDocument();
  let html = '';
  for (let i = 0; i < 400; i++) {
    html += `<div class="row"><span id="hud-a-${i}">a</span><span id="hud-b-${i}">b</span><span id="hud-c-${i}">c</span></div>`;
  }
  d.body.innerHTML = html;
  assert.equal(d.querySelectorAll('#hud-a-399').length, 1);
  assert.equal(d.querySelector('#hud-a-399').tagName, 'SPAN');
  assert.equal(d.querySelector('#hud-a-399, #hud-b-399').id, 'hud-a-399');
  assert.equal(d.querySelectorAll('#hud-a-399, #hud-b-399').length, 2);
  assert.equal(d.querySelector('#hud-b-10, #hud-a-5').id, 'hud-a-5');
  assert.equal(d.querySelectorAll('#hud-a-1, #hud-a-1').length, 1);
  d.querySelector('#hud-c-399');
  const t0 = performance.now();
  for (let i = 0; i < 5000; i++) {
    const hit = d.querySelector(`#hud-a-${i % 400}`);
    if (!hit) throw new Error('miss');
  }
  const queryMs = performance.now() - t0;
  assert.ok(queryMs < 250, `5000 #id queries took ${queryMs.toFixed(1)}ms (expected fast path)`);
  assert.ok(d._dirtyIndex instanceof Map);
  const nodes = [];
  for (let i = 0; i < 3000; i++) {
    const n = d.createElement('div');
    d.body.appendChild(n);
    nodes.push(n);
  }
  d.flushDirtyBatch({ notify: false });
  const t1 = performance.now();
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < nodes.length; i++) nodes[i].setAttribute('data-i', String(i));
    assert.equal(d.dirtyPendingCount, 3000);
    assert.equal(d.flushDirtyBatch({ notify: false }).length, 3000);
  }
  const dirtyMs = performance.now() - t1;
  assert.ok(dirtyMs < 150, `3000-node dirty merge x3 took ${dirtyMs.toFixed(1)}ms (expected linear)`);
  const x = nodes[10];
  const y = nodes[0];
  y.setAttribute('a', '1');
  x.setAttribute('b', '2');
  y.setAttribute('c', '3');
  const batch = d.flushDirtyBatch({ notify: false });
  assert.deepEqual(batch.map((r) => r.node), [y, x]);
  assert.ok((batch[0].mask & DIRTY.ATTR) !== 0);
});
