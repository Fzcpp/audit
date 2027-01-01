import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { createHistory } from '../../src/air-webhost/history.mjs';
import { createLocation } from '../../src/air-webhost/location.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const BASE = 'https://example.com/app/index.html?a=1#top';
const VIEWPORT = { width: 800, height: 600, dpr: 1 };

function makeHost(baseUrl = BASE) {
  const doc = buildDocumentFromHtml('<html><head></head><body></body></html>');
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl });
  return { host, win: host.window, loc: host.location, hist: host.history };
}

function makeStandalone(baseUrl = BASE) {
  const calls = [];
  const loc = createLocation(baseUrl, {
    onAssign: (next, previous) => calls.push(['assign', previous, next]),
    onReplace: (next, previous) => calls.push(['replace', previous, next]),
  });
  const pops = [];
  const hist = createHistory({
    location: loc,
    dispatchPopState: (state, previousUrl, nextUrl) => pops.push([state, previousUrl, nextUrl]),
  });
  return { loc, hist, calls, pops };
}

test('location.hash assignment with the same value is a no-op: no hooks, no history entry, no hashchange', async () => {
  const { loc, calls } = makeStandalone('https://example.com/p#same');
  loc.hash = '#same';
  loc.hash = 'same';
  assert.deepEqual(calls, []);
  assert.equal(loc.href, 'https://example.com/p#same');

  const { host, win, loc: hloc, hist } = makeHost('https://example.com/p#same');
  const seen = [];
  win.addEventListener('hashchange', (event) => seen.push(event.newURL));
  const beforeLength = hist.length;
  hloc.hash = '#same';
  await Promise.resolve();
  assert.deepEqual(seen, []);
  assert.equal(hist.length, beforeLength);
  assert.equal(hloc.hash, '#same');
  host.dispose();
});

test('empty hash/search and ignored opaque pathname writes are no-ops when nothing changes', () => {
  const bare = makeStandalone('https://example.com/p?x=1');
  bare.loc.hash = '';
  bare.loc.hash = '#';
  // '#' keeps the separator present in the href but the fragment part is
  // unchanged (''), so the second write must be a no-op too.
  assert.equal(bare.calls.length, 1);
  assert.deepEqual(bare.calls[0], ['assign', 'https://example.com/p?x=1', 'https://example.com/p?x=1#']);
  assert.equal(bare.loc.href, 'https://example.com/p?x=1#');
  assert.equal(bare.loc.hash, '');
  bare.calls.length = 0;
  bare.loc.hash = '#';
  assert.deepEqual(bare.calls, []);

  const opaque = makeStandalone('about:blank#x');
  opaque.loc.pathname = '/ignored';
  opaque.loc.pathname = 'still-ignored';
  assert.deepEqual(opaque.calls, []);
  assert.equal(opaque.loc.href, 'about:blank#x');
});

test('location.hash change updates href and dispatches hashchange with oldURL/newURL', async () => {
  const { host, win, loc, hist } = makeHost();
  const seen = [];
  win.addEventListener('hashchange', (event) => {
    seen.push([event.oldURL, event.newURL, loc.href]);
  });
  const beforeLength = hist.length;
  loc.hash = 'battle';
  // The URL, the history entry, and (in this host) the hashchange dispatch
  // all happen synchronously within the setter: the host registers the
  // onAssign hook directly and has no queueMicrotask/timer hop on this path,
  // unlike postMessage which defers. Pin the observable contract instead:
  // href + entry updated, listener sees correct old/new URLs, and no second
  // (deferred) copy arrives after a microtask turn.
  assert.equal(loc.href, 'https://example.com/app/index.html?a=1#battle');
  assert.equal(hist.length, beforeLength + 1);
  assert.deepEqual(seen, [[
    'https://example.com/app/index.html?a=1#top',
    'https://example.com/app/index.html?a=1#battle',
    'https://example.com/app/index.html?a=1#battle',
  ]]);
  await Promise.resolve();
  assert.equal(seen.length, 1);
  host.dispose();
});

test('pushState/replaceState fire neither popstate nor hashchange, even when only the hash changes', async () => {
  const { host, win, loc, hist } = makeHost();
  const seen = [];
  win.addEventListener('popstate', () => seen.push('popstate'));
  win.addEventListener('hashchange', (event) => seen.push(['hashchange', event.oldURL, event.newURL]));
  hist.pushState({ step: 1 }, '', '#pushed');
  hist.replaceState({ step: 2 }, '', '#replaced');
  assert.equal(loc.href, 'https://example.com/app/index.html?a=1#replaced');
  assert.deepEqual(hist.state, { step: 2 });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(seen, []);
  host.dispose();

  const solo = makeStandalone();
  solo.hist.pushState({ step: 1 }, '', '#pushed');
  solo.hist.replaceState({ step: 2 }, '', '#replaced');
  assert.deepEqual(solo.pops, []);
  assert.equal(solo.loc.href, 'https://example.com/app/index.html?a=1#replaced');
});

test('history back/go traversal updates location, fires popstate with entry state, and hashchange only on fragment-only moves', async () => {
  const { host, win, loc, hist } = makeHost();
  const order = [];
  win.addEventListener('popstate', (event) => order.push(['popstate', event.state, loc.href]));
  win.addEventListener('hashchange', (event) => order.push(['hashchange', event.oldURL, event.newURL]));
  hist.pushState({ step: 1 }, '', '#a');
  hist.pushState({ step: 2 }, '', '?x=2#a');
  hist.pushState({ step: 3 }, '', '?x=2#b');
  assert.equal(hist.length, 4);
  order.length = 0;

  // Same search, different fragment: popstate then hashchange.
  hist.back();
  assert.equal(loc.href, 'https://example.com/app/index.html?x=2#a');
  assert.deepEqual(hist.state, { step: 2 });
  assert.deepEqual(order, [
    ['popstate', { step: 2 }, 'https://example.com/app/index.html?x=2#a'],
    ['hashchange', 'https://example.com/app/index.html?x=2#b', 'https://example.com/app/index.html?x=2#a'],
  ]);

  // Search differs but fragment stays '#a': popstate only.
  order.length = 0;
  hist.back();
  assert.equal(loc.href, 'https://example.com/app/index.html?a=1#a');
  assert.deepEqual(hist.state, { step: 1 });
  assert.deepEqual(order, [['popstate', { step: 1 }, 'https://example.com/app/index.html?a=1#a']]);

  // Multi-step jump across both search and fragment: popstate only, oldURL
  // would be the entry being left but the move is not fragment-only.
  order.length = 0;
  hist.go(2);
  assert.equal(loc.href, 'https://example.com/app/index.html?x=2#b');
  assert.deepEqual(hist.state, { step: 3 });
  assert.deepEqual(order, [['popstate', { step: 3 }, 'https://example.com/app/index.html?x=2#b']]);
  await Promise.resolve();
  host.dispose();
});

test('search/pathname setters keep href absolute and preserve the other components', () => {
  const { loc, calls } = makeStandalone('https://example.com/app/page.html?a=1#old');
  loc.search = '?x=1#frag';
  assert.equal(loc.search, '?x=1%23frag');
  assert.equal(loc.hash, '#old');
  assert.equal(loc.href, 'https://example.com/app/page.html?x=1%23frag#old');
  loc.pathname = '/next/../rooted.html';
  assert.equal(loc.href, 'https://example.com/rooted.html?x=1%23frag#old');
  assert.equal(loc.pathname, '/rooted.html');
  loc.search = '';
  assert.equal(loc.href, 'https://example.com/rooted.html#old');
  assert.equal(loc.search, '');
  assert.deepEqual(calls.map(([kind]) => kind), ['assign', 'assign', 'assign']);
});

test('hash with # inside the query and percent-encoding survive component writes', () => {
  const { loc } = makeStandalone('https://example.com/app/page.html?x=1#frag');
  loc.hash = 'a#b';
  assert.equal(loc.href, 'https://example.com/app/page.html?x=1#a#b');
  assert.equal(loc.hash, '#a#b');
  loc.hash = 'café section';
  assert.equal(loc.href, 'https://example.com/app/page.html?x=1#caf%C3%A9%20section');
  loc.search = '?q=a #b';
  assert.equal(loc.href, 'https://example.com/app/page.html?q=a%20%23b#caf%C3%A9%20section');
  assert.equal(loc.search, '?q=a%20%23b');
  assert.equal(loc.hash, '#caf%C3%A9%20section');
  // A pre-encoded fragment is preserved, not double-encoded.
  loc.hash = '#caf%C3%A9';
  assert.equal(loc.hash, '#caf%C3%A9');
});

test('relative href resolution through pushState and assign stays absolute', () => {
  const { loc, hist } = makeStandalone('https://example.com/app/sub/page.html?old=1#frag');
  hist.pushState({ n: 1 }, '', '../other dir/p.html');
  assert.equal(loc.href, 'https://example.com/app/other%20dir/p.html');
  hist.pushState({ n: 2 }, '', '?fresh=2');
  assert.equal(loc.href, 'https://example.com/app/other%20dir/p.html?fresh=2');
  hist.pushState({ n: 3 }, '', '#only-hash');
  assert.equal(loc.href, 'https://example.com/app/other%20dir/p.html?fresh=2#only-hash');
  loc.assign('/rooted.html#end');
  assert.equal(loc.href, 'https://example.com/rooted.html#end');
  assert.equal(new URL(loc.href).href, loc.href);
});

test('cross-origin and opaque pushState/replaceState URLs throw SecurityError and never corrupt state', () => {
  const { loc, hist, pops } = makeStandalone('https://example.com/app/index.html?x=1#a');
  hist.pushState({ step: 1 }, '', '#b');
  const snapshot = {
    href: loc.href,
    length: hist.length,
    state: hist.state,
  };
  const badUrls = [
    'https://other.example/x',
    '//other.example/x',
    'http://example.com/app/index.html',
    'https://example.com:8443/app/index.html',
    'about:blank',
    'javascript:alert(1)',
    'data:text/html,hi',
  ];
  for (const bad of badUrls) {
    assert.throws(
      () => hist.pushState({ bad: true }, '', bad),
      (err) => err.name === 'SecurityError' && err.code === 18,
      `pushState(${bad}) must throw SecurityError`,
    );
    assert.throws(
      () => hist.replaceState({ bad: true }, '', bad),
      (err) => err.name === 'SecurityError',
      `replaceState(${bad}) must throw SecurityError`,
    );
    assert.equal(loc.href, snapshot.href);
    assert.equal(hist.length, snapshot.length);
    assert.deepEqual(hist.state, snapshot.state);
  }
  assert.deepEqual(pops, []);
  // A same-origin URL that only differs by the default port is accepted.
  hist.pushState({ step: 2 }, '', 'https://example.com:443/app/next.html');
  assert.equal(loc.href, 'https://example.com/app/next.html');
  assert.deepEqual(hist.state, { step: 2 });
});

test('history go() edge deltas are silent no-ops', () => {
  const { loc, hist, pops } = makeStandalone();
  hist.pushState({ step: 1 }, '', '#next');
  pops.length = 0;
  const href = loc.href;
  hist.go(0);
  hist.go(Number.NaN);
  hist.go('not-a-number');
  hist.go(undefined);
  hist.go(99);
  hist.go(-99);
  assert.deepEqual(pops, []);
  assert.equal(loc.href, href);
  assert.deepEqual(hist.state, { step: 1 });
  assert.equal(hist.length, 2);
});
