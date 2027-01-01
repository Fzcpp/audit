import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { createLocation } from '../../src/air-webhost/location.mjs';
import { VURLSearchParams } from '../../src/air-webhost/url.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const BASE = 'https://example.com/app/index.html';
const VIEWPORT = { width: 800, height: 600, dpr: 1 };

function makeHost(baseUrl = BASE) {
  const doc = buildDocumentFromHtml('<html><head></head><body></body></html>');
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl });
  return { doc, host, win: host.window, loc: host.location, hist: host.history };
}

test('location.hash/search/pathname setters rewrite one component and empty clears it', () => {
  const loc = createLocation('https://example.com/app/page.html?a=1#old');
  loc.hash = '#fresh';
  assert.equal(loc.href, 'https://example.com/app/page.html?a=1#fresh');
  loc.hash = '';
  assert.equal(loc.href, 'https://example.com/app/page.html?a=1');
  assert.equal(loc.hash, '');
  loc.search = '?b=2';
  assert.equal(loc.href, 'https://example.com/app/page.html?b=2');
  loc.search = '';
  assert.equal(loc.href, 'https://example.com/app/page.html');
  loc.pathname = '/next.html';
  assert.equal(loc.href, 'https://example.com/next.html');
  loc.hash = 'section';
  assert.equal(loc.href, 'https://example.com/next.html#section');
  // Native parity: pathname='' becomes '/' for special schemes, not "unchanged".
  loc.pathname = '';
  assert.equal(loc.href, 'https://example.com/#section');
  assert.equal(loc.pathname, '/');
});

test('location component setters match native edges: hash #, search with #, pathname dot segments', () => {
  const loc = createLocation('https://example.com/app/page.html?a=1#old');
  loc.hash = '#';
  assert.equal(loc.href, 'https://example.com/app/page.html?a=1#');
  assert.equal(loc.hash, '');
  loc.hash = '#x';
  loc.search = '?';
  assert.equal(loc.href, 'https://example.com/app/page.html?#x');
  assert.equal(loc.search, '');
  loc.search = '';
  assert.equal(loc.href, 'https://example.com/app/page.html#x');
  loc.search = '?x=1#frag';
  assert.equal(loc.href, 'https://example.com/app/page.html?x=1%23frag#x');
  assert.equal(loc.search, '?x=1%23frag');
  assert.equal(loc.hash, '#x');
  loc.pathname = 'a/../b';
  assert.equal(loc.href, 'https://example.com/b?x=1%23frag#x');
  loc.pathname = '/a//../b';
  assert.equal(loc.href, 'https://example.com/a/b?x=1%23frag#x');
  loc.pathname = '/a?b#c';
  assert.equal(loc.pathname, '/a%3Fb%23c');
  assert.equal(loc.href, 'https://example.com/a%3Fb%23c?x=1%23frag#x');

  const foo = createLocation('foo://example.com/a/b?x=1#h');
  foo.pathname = '';
  assert.equal(foo.href, 'foo://example.com?x=1#h');
  assert.equal(foo.pathname, '');
  const opaque = createLocation('about:blank#x');
  opaque.pathname = '/x';
  assert.equal(opaque.href, 'about:blank#x');
  assert.equal(opaque.pathname, 'blank');
});

test('fragment-only navigations dispatch hashchange with old/new URLs and push history', async () => {
  const { host, win, loc, hist } = makeHost();
  const seen = [];
  win.addEventListener('hashchange', (event) => {
    seen.push([event.oldURL, event.newURL, event.type]);
  });
  win.onhashchange = (event) => seen.push(['onhashchange', event.newURL]);
  const beforeLength = hist.length;
  loc.hash = '#section-2';
  assert.deepEqual(seen, [
    ['https://example.com/app/index.html', 'https://example.com/app/index.html#section-2', 'hashchange'],
    ['onhashchange', 'https://example.com/app/index.html#section-2'],
  ]);
  assert.equal(hist.length, beforeLength + 1);
  loc.assign('#other');
  assert.equal(seen.length, 4);
  assert.equal(seen[2][0], 'https://example.com/app/index.html#section-2');
  assert.equal(seen[2][1], 'https://example.com/app/index.html#other');
  loc.href = 'https://example.com/app/sub/page.html#there';
  assert.equal(seen.length, 4, 'non-fragment-only navigation must not fire hashchange');
  assert.equal(loc.href, 'https://example.com/app/sub/page.html#there');
  host.dispose();
});

test('history traversal across fragment-only entries fires popstate then hashchange', () => {
  const { host, win, loc, hist } = makeHost();
  const order = [];
  win.addEventListener('popstate', () => order.push('popstate'));
  win.addEventListener('hashchange', (event) => order.push(['hashchange', event.oldURL, event.newURL]));
  loc.hash = '#a';
  loc.hash = '#b';
  order.length = 0;
  hist.back();
  assert.equal(loc.href, 'https://example.com/app/index.html#a');
  assert.deepEqual(order, [
    'popstate',
    ['hashchange', 'https://example.com/app/index.html#b', 'https://example.com/app/index.html#a'],
  ]);
  hist.forward();
  assert.equal(loc.href, 'https://example.com/app/index.html#b');
  assert.equal(order.length, 4);
  assert.equal(order[2], 'popstate');
  assert.deepEqual(order[3], [
    'hashchange',
    'https://example.com/app/index.html#a',
    'https://example.com/app/index.html#b',
  ]);
  host.dispose();
});

test('traversal hashchange attributes the entry being left for pushState-created entries', () => {
  const { host, win, loc, hist } = makeHost();
  const order = [];
  win.addEventListener('popstate', () => order.push('popstate'));
  win.addEventListener('hashchange', (event) => order.push(['hashchange', event.oldURL, event.newURL]));
  loc.hash = '#a';
  hist.pushState({ step: 1 }, '', '#b');
  order.length = 0;
  hist.back();
  assert.equal(loc.href, 'https://example.com/app/index.html#a');
  assert.deepEqual(order, [
    'popstate',
    ['hashchange', 'https://example.com/app/index.html#b', 'https://example.com/app/index.html#a'],
  ]);
  order.length = 0;
  hist.forward();
  assert.equal(loc.href, 'https://example.com/app/index.html#b');
  assert.deepEqual(order, [
    'popstate',
    ['hashchange', 'https://example.com/app/index.html#a', 'https://example.com/app/index.html#b'],
  ]);
  order.length = 0;
  hist.back();
  assert.equal(loc.href, 'https://example.com/app/index.html#a');
  assert.deepEqual(order, [
    'popstate',
    ['hashchange', 'https://example.com/app/index.html#b', 'https://example.com/app/index.html#a'],
  ]);
  host.dispose();
});

test('traversal across a query-only change fires popstate without hashchange', () => {
  const { host, win, loc, hist } = makeHost();
  const order = [];
  win.addEventListener('popstate', () => order.push('popstate'));
  win.addEventListener('hashchange', (event) => order.push(['hashchange', event.oldURL, event.newURL]));
  hist.pushState({}, '', '#a');
  hist.pushState({}, '', '?x=1#b');
  order.length = 0;
  hist.back();
  assert.equal(loc.href, 'https://example.com/app/index.html#a');
  assert.deepEqual(order, ['popstate']);
  order.length = 0;
  hist.forward();
  assert.equal(loc.href, 'https://example.com/app/index.html?x=1#b');
  assert.deepEqual(order, ['popstate']);
  host.dispose();
});

test('pushState/replaceState reject cross-origin URLs with SecurityError and leave state untouched', () => {
  const { host, loc, hist } = makeHost();
  const beforeHref = loc.href;
  const beforeLength = hist.length;
  assert.throws(() => hist.pushState({ step: 1 }, '', 'https://other.example/x'), (err) => {
    assert.equal(err.name, 'SecurityError');
    assert.match(err.message, /cross-origin/);
    return true;
  });
  assert.throws(() => hist.replaceState({ step: 1 }, '', 'about:blank'), (err) => err.name === 'SecurityError');
  assert.equal(loc.href, beforeHref);
  assert.equal(hist.length, beforeLength);
  assert.equal(hist.state, null);
  hist.pushState({ step: 2 }, '', 'step2.html?x=1#h');
  assert.equal(loc.href, 'https://example.com/app/step2.html?x=1#h');
  assert.deepEqual(hist.state, { step: 2 });
  hist.replaceState({ step: 3 }, '', '/rooted.html');
  assert.equal(loc.href, 'https://example.com/rooted.html');
  assert.deepEqual(hist.state, { step: 3 });
  host.dispose();
});

test('VURLSearchParams delete/has accept an optional value argument like native', () => {
  const params = new VURLSearchParams('x=1&x=2&y=3');
  assert.equal(params.has('x', '2'), true);
  assert.equal(params.has('x', '9'), false);
  assert.equal(params.has('missing', '1'), false);
  params.delete('x', '1');
  assert.equal(params.toString(), 'x=2&y=3');
  params.delete('x');
  assert.equal(params.toString(), 'y=3');
  const seen = [];
  const live = new VURLSearchParams('a=1');
  live.forEach((value, key) => {
    seen.push(key);
    if (key === 'a') live.append('b', '2');
  });
  assert.deepEqual(seen, ['a', 'b']);
  assert.equal(live.toString(), 'a=1&b=2');
});

test('window.postMessage accepts an options object targetOrigin', async () => {
  const doc = buildDocumentFromHtml(
    '<script>window.__got = [];'
    + ' addEventListener("message", (e) => window.__got.push([e.data, e.origin]));</script>',
  );
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE });
  const win = host.window;
  const context = vm.createContext(win);
  await host.runScripts({
    evaluator: (code, _ctx, meta) => vm.runInContext(code, context, { filename: meta && meta.moduleUrl ? meta.moduleUrl : undefined }),
    loadBytes: async () => { throw new Error('no scripts are external in this fixture'); },
  });
  win.postMessage({ v: 1 }, { targetOrigin: 'https://example.com' });
  win.postMessage('plain', '*');
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(JSON.parse(JSON.stringify(win.__got)), [
    [{ v: 1 }, 'https://example.com'],
    ['plain', '*'],
  ]);
  assert.deepEqual(host.selfMessages.map((entry) => entry.targetOrigin), ['https://example.com', '*']);
  host.dispose();
});

test('parentWindow.postMessage unwraps an options object targetOrigin and calls the hook', () => {
  const { host } = makeHost();
  host.parentWindow.postMessage({ v: 1 }, { targetOrigin: 'https://example.com' });
  host.parentWindow.postMessage('plain', '*');
  host.parentWindow.postMessage('none');
  assert.deepEqual(
    host.postedMessages.map((entry) => entry.targetOrigin),
    ['https://example.com', '*', '*'],
  );
  assert.equal(host.postedMessages[0].targetOrigin, 'https://example.com');
  host.dispose();

  const doc = buildDocumentFromHtml('<html><head></head><body></body></html>');
  const seen = [];
  const withHook = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: BASE,
    onPostMessage: (message, targetOrigin) => seen.push([message, targetOrigin]),
  });
  withHook.parentWindow.postMessage('hi', { targetOrigin: 'https://example.com' });
  assert.deepEqual(seen, [['hi', 'https://example.com']]);
  withHook.dispose();
});
