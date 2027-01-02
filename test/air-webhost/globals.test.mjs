import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import {
  VCustomEvent,
  VErrorEvent,
} from '../../src/air-webhost/events.mjs';
import { createMemoryStorage } from '../../src/air-webhost/storage.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { VEvent, EVENT_PHASE } from '../../src/air-vnode/events.mjs';
import { createFakePlatform } from './helpers.mjs';

function blankDoc(html = '<html><head></head><body></body></html>') {
  return buildDocumentFromHtml(html);
}

const DEFAULT_VIEWPORT = { width: 800, height: 600, dpr: 1 };

test('createAirWebHost validates options and requires a VirtualDocument', () => {
  assert.throws(() => createAirWebHost(), TypeError);
  assert.throws(() => createAirWebHost(null), TypeError);
  assert.throws(() => createAirWebHost({}), TypeError);
  assert.throws(() => createAirWebHost({ doc: { nodeType: 1 } }), TypeError);
  const doc = blankDoc();
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  assert.equal(host.document, doc);
  assert.equal(host.innerWidth, 800);
  assert.equal(host.innerHeight, 600);
  assert.equal(host.devicePixelRatio, 1);
  host.dispose();
});

test('window/self cycle, embedded parent/top proxy and document wiring', () => {
  const doc = blankDoc();
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  assert.equal(win.window, win);
  assert.equal(win.self, win);
  assert.equal(win.globalThis, win);
  assert.equal(win.document, doc);
  assert.equal(host.document, doc);
  assert.equal(doc.defaultView, win);
  assert.equal(typeof win.nodeType, 'number');
  assert.notEqual(win.parent, win);
  assert.notEqual(win.top, win);
  assert.equal(win.top, win.parent);
  assert.equal(win.parent, host.parentWindow);
  assert.equal(typeof win.parent.postMessage, 'function');
  assert.equal(win.parent.parent, win.parent);
  assert.equal(win.parent.top, win.parent);
  assert.equal(win.innerWidth, 800);
  assert.equal(win.innerHeight, 600);
  assert.equal(win.devicePixelRatio, 1);
  host.dispose();
});

test('window events support add/remove/dispatch and bubbling from VNodes', () => {
  const doc = buildDocumentFromHtml('<html><body><div id="host"><button id="go">Go</button></div></body></html>');
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  const button = doc.getElementById('go');
  const seen = [];
  const onClick = (event) => {
    seen.push({
      type: event.type,
      target: event.target,
      currentTarget: event.currentTarget,
      phase: event.eventPhase,
    });
  };
  win.addEventListener('click', onClick);
  button.click();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].target, button);
  assert.equal(seen[0].currentTarget, win);
  assert.equal(seen[0].phase, EVENT_PHASE.BUBBLING_PHASE);

  win.removeEventListener('click', onClick);
  button.click();
  assert.equal(seen.length, 1);

  let onceCount = 0;
  win.addEventListener('ping', () => { onceCount += 1; }, { once: true });
  win.dispatchEvent(new VEvent('ping'));
  win.dispatchEvent(new VEvent('ping'));
  assert.equal(onceCount, 1);

  const direct = [];
  win.addEventListener('direct', (event) => {
    direct.push(event.target === win && event.currentTarget === win && event.eventPhase === EVENT_PHASE.AT_TARGET);
  });
  win.dispatchEvent(new VEvent('direct'));
  assert.deepEqual(direct, [true]);
  assert.throws(() => win.dispatchEvent({}), TypeError);
  host.dispose();
});

test('window event listener exceptions are captured in the console proxy and do not stop dispatch', () => {
  const doc = blankDoc();
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  let after = 0;
  win.addEventListener('boom', () => { throw new Error('listener exploded'); });
  win.addEventListener('boom', () => { after += 1; });
  const result = win.dispatchEvent(new VEvent('boom'));
  assert.equal(result, true);
  assert.equal(after, 1);
  assert.equal(host.console.errors(), 1);
  assert.equal(host.console.entries[0].level, 'error');
  assert.match(String(host.console.entries[0].args[0]), /window event listener threw/);
  host.dispose();
});

test('location parses baseUrl components and resolves relative assign/replace/href', () => {
  const doc = blankDoc();
  const host = createAirWebHost({
    doc,
    viewport: DEFAULT_VIEWPORT,
    baseUrl: 'https://example.com/app/index.html?x=1#top',
  });
  const loc = host.location;
  assert.equal(host.window.location, loc);
  assert.equal(loc.href, 'https://example.com/app/index.html?x=1#top');
  assert.equal(loc.protocol, 'https:');
  assert.equal(loc.host, 'example.com');
  assert.equal(loc.pathname, '/app/index.html');
  assert.equal(loc.search, '?x=1');
  assert.equal(loc.hash, '#top');
  assert.equal(loc.origin, 'https://example.com');

  loc.assign('../other/page.js?q=2#h');
  assert.equal(loc.href, 'https://example.com/other/page.js?q=2#h');
  assert.equal(loc.pathname, '/other/page.js');
  assert.equal(loc.search, '?q=2');
  assert.equal(loc.hash, '#h');

  loc.replace('#only-hash');
  assert.equal(loc.href, 'https://example.com/other/page.js?q=2#only-hash');
  assert.equal(loc.search, '?q=2');

  loc.href = 'rel/child.html';
  assert.equal(loc.href, 'https://example.com/other/rel/child.html');
  assert.equal(loc.hash, '');
  assert.equal(loc.search, '');

  host.window.location = '/assigned/from/window.html?k=1';
  assert.equal(loc.href, 'https://example.com/assigned/from/window.html?k=1');
  assert.equal(host.window.location, loc);
  host.dispose();
});

test('history pushState/replaceState/back/forward/go update location and dispatch popstate', () => {
  const doc = blankDoc();
  const host = createAirWebHost({
    doc,
    viewport: DEFAULT_VIEWPORT,
    baseUrl: 'https://example.com/app/start.html',
  });
  const win = host.window;
  const hist = host.history;
  assert.equal(win.history, hist);
  assert.equal(hist.length, 1);
  assert.equal(hist.state, null);

  const events = [];
  win.addEventListener('popstate', (event) => {
    events.push({ kind: 'listener', state: event.state });
  });
  win.onpopstate = (event) => {
    events.push({ kind: 'onpopstate', state: event.state });
  };

  hist.pushState({ step: 1 }, '', 'one.html');
  assert.equal(hist.length, 2);
  assert.deepEqual(hist.state, { step: 1 });
  assert.equal(host.location.href, 'https://example.com/app/one.html');

  hist.pushState({ step: 2 }, '', 'two.html?x=1#h');
  assert.equal(hist.length, 3);
  assert.equal(host.location.href, 'https://example.com/app/two.html?x=1#h');

  hist.replaceState({ step: 3 }, '', 'two-replaced.html');
  assert.equal(hist.length, 3);
  assert.deepEqual(hist.state, { step: 3 });
  assert.equal(host.location.href, 'https://example.com/app/two-replaced.html');

  hist.back();
  assert.deepEqual(hist.state, { step: 1 });
  assert.equal(host.location.href, 'https://example.com/app/one.html');
  hist.forward();
  assert.deepEqual(hist.state, { step: 3 });
  assert.equal(host.location.href, 'https://example.com/app/two-replaced.html');
  hist.go(-2);
  assert.equal(hist.state, null);
  assert.equal(host.location.href, 'https://example.com/app/start.html');
  hist.go(10);
  assert.equal(hist.state, null);
  assert.equal(events.length, 6);
  assert.deepEqual(events[0], { kind: 'listener', state: { step: 1 } });
  assert.deepEqual(events[1], { kind: 'onpopstate', state: { step: 1 } });
  assert.deepEqual(events[4], { kind: 'listener', state: null });

  hist.pushState('state-without-url');
  assert.equal(hist.length, 2);
  assert.equal(hist.state, 'state-without-url');
  assert.equal(host.location.href, 'https://example.com/app/start.html');
  hist.back();
  assert.equal(hist.state, null);
  hist.pushState('branch');
  assert.equal(hist.length, 2);
  host.dispose();
});

test('localStorage uses an in-memory Map implementation by default', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  const storage = host.localStorage;
  assert.equal(host.window.localStorage, storage);
  assert.equal(storage.length, 0);
  storage.setItem('score', 42);
  storage.setItem('name', 'audit');
  assert.equal(storage.getItem('score'), '42');
  assert.equal(storage.getItem('missing'), null);
  assert.equal(storage.length, 2);
  assert.equal(storage.key(0), 'score');
  assert.equal(storage.key(1), 'name');
  storage.removeItem('score');
  assert.equal(storage.getItem('score'), null);
  assert.equal(storage.length, 1);
  storage.clear();
  assert.equal(storage.length, 0);

  const other = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  assert.equal(other.localStorage.length, 0);
  host.dispose();
  other.dispose();
});

test('localStorage honors injected env implementation and plain seed objects', () => {
  const calls = [];
  const injected = {
    getItem(key) { calls.push(['get', key]); return 'v:' + key; },
    setItem(key, value) { calls.push(['set', key, value]); },
    removeItem(key) { calls.push(['remove', key]); },
  };
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT, env: { localStorage: injected } });
  assert.equal(host.localStorage, injected);
  assert.equal(host.window.localStorage, injected);
  assert.equal(host.localStorage.getItem('k'), 'v:k');
  host.localStorage.setItem('k', '1');
  host.localStorage.removeItem('k');
  assert.deepEqual(calls, [['get', 'k'], ['set', 'k', '1'], ['remove', 'k']]);
  host.dispose();

  const seeded = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    env: { localStorage: { prefill: 'yes' } },
  });
  assert.equal(seeded.localStorage.getItem('prefill'), 'yes');
  assert.equal(seeded.localStorage.length, 1);
  seeded.dispose();

  const mem = createMemoryStorage([['a', '1']]);
  const withOption = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT, localStorage: mem });
  assert.equal(withOption.localStorage, mem);
  withOption.dispose();
});

test('matchMedia evaluates air-style media queries and resize notifies changes', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: { width: 800, height: 600, dpr: 1 } });
  const wide = host.matchMedia('(min-width: 700px)');
  const tall = host.matchMedia('(min-height: 650px)');
  const combined = host.matchMedia('(max-width: 500px), screen and (min-width: 750px)');
  const unknown = host.matchMedia('(color: 8)');
  assert.equal(wide.media, '(min-width: 700px)');
  assert.equal(wide.matches, true);
  assert.equal(tall.matches, false);
  assert.equal(combined.matches, true);
  assert.equal(unknown.matches, false);

  const wideEvents = [];
  const onWideListener = (event) => wideEvents.push({ via: 'listener', matches: event.matches, media: event.media });
  wide.addEventListener('change', onWideListener);
  wide.onchange = (event) => wideEvents.push({ via: 'onchange', matches: event.matches, media: event.media });
  let tallEvents = 0;
  const onTall = () => { tallEvents += 1; };
  tall.addListener(onTall);

  host.resize({ width: 600, height: 600, dpr: 1 });
  assert.equal(wide.matches, false);
  assert.equal(tall.matches, false);
  assert.equal(combined.matches, false);
  assert.equal(wideEvents.length, 2);
  assert.deepEqual(wideEvents[0], { via: 'listener', matches: false, media: '(min-width: 700px)' });
  assert.deepEqual(wideEvents[1], { via: 'onchange', matches: false, media: '(min-width: 700px)' });
  assert.equal(tallEvents, 0);

  host.resize({ width: 600, height: 700, dpr: 1 });
  assert.equal(wideEvents.length, 2);
  assert.equal(tall.matches, true);
  assert.equal(tallEvents, 1);

  host.resize({ width: 600, height: 700, dpr: 1 });
  assert.equal(tallEvents, 1);

  tall.removeListener(onTall);
  tall.onchange = () => { tallEvents += 100; };
  wide.removeEventListener('change', onWideListener);
  wide.onchange = null;
  host.resize({ width: 900, height: 700, dpr: 1 });
  assert.equal(wide.matches, true);
  assert.equal(tall.matches, true);
  assert.equal(wideEvents.length, 2);
  assert.equal(tallEvents, 1);
  host.dispose();
});

test('performance.now follows injected clock, platform.now, scheduler.now or env clock', () => {
  const clockHost = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    clock: { now: () => 42.5 },
  });
  assert.equal(clockHost.window.performance.now(), 42.5);
  assert.equal(clockHost.performance.now(), 42.5);
  clockHost.dispose();

  const platformHost = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    platform: { now: () => 123, getViewport: () => ({ width: 640, height: 480, dpr: 2 }) },
    clock: () => 7,
  });
  assert.equal(platformHost.performance.now(), 7);
  platformHost.dispose();

  const platformOnly = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    platform: { now: () => 123 },
  });
  assert.equal(platformOnly.performance.now(), 123);
  platformOnly.dispose();

  const schedulerOnly = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    scheduler: { now: () => 77 },
  });
  assert.equal(schedulerOnly.performance.now(), 77);
  schedulerOnly.dispose();

  const envHost = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    env: { performance: { now: () => 9.5 } },
  });
  assert.equal(envHost.performance.now(), 9.5);
  envHost.dispose();

  const fallback = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  assert.equal(fallback.performance.now(), 0);
  fallback.dispose();
});

test('navigator provides defaults including maxTouchPoints and forwards injected keys', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  assert.equal(host.window.navigator, host.navigator);
  assert.deepEqual({ ...host.navigator }, {
    userAgent: 'AirWebHost/1.0',
    platform: 'air',
    language: 'zh-CN',
    maxTouchPoints: 0,
  });
  host.dispose();

  const custom = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    env: {
      navigator: {
        userAgent: 'GameShell/2',
        platform: '',
        maxTouchPoints: 5,
        hardwareConcurrency: 8,
        vendor: 'ACME',
        onLine: false,
      },
    },
    navigator: { language: 'en-US', vendor: 'Override' },
  });
  assert.equal(custom.navigator.userAgent, 'GameShell/2');
  assert.equal(custom.navigator.platform, 'air');
  assert.equal(custom.navigator.language, 'en-US');
  assert.equal(custom.navigator.maxTouchPoints, 5);
  assert.equal(custom.navigator.hardwareConcurrency, 8);
  assert.equal(custom.navigator.vendor, 'Override');
  assert.equal(custom.navigator.onLine, false);
  assert.equal(custom.window.navigator.maxTouchPoints, 5);
  custom.dispose();

  const optionNavigator = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    navigator: { maxTouchPoints: 2, language: '' },
  });
  assert.equal(optionNavigator.navigator.maxTouchPoints, 2);
  assert.equal(optionNavigator.navigator.language, 'zh-CN');
  optionNavigator.dispose();
});

test('Event, CustomEvent and ErrorEvent constructors default to air-vnode events and accept injections', () => {
  const doc = blankDoc();
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  assert.equal(win.Event, VEvent);
  assert.equal(win.CustomEvent, VCustomEvent);
  assert.equal(win.ErrorEvent, VErrorEvent);

  const event = new win.Event('tick', { bubbles: true, cancelable: true });
  assert.equal(event.type, 'tick');
  assert.equal(event.bubbles, true);
  assert.equal(event.cancelable, true);

  const custom = new win.CustomEvent('game', { detail: { score: 3 }, bubbles: true });
  assert.equal(custom.type, 'game');
  assert.deepEqual(custom.detail, { score: 3 });
  const seen = [];
  win.addEventListener('game', (ev) => seen.push(ev.detail));
  win.dispatchEvent(custom);
  assert.deepEqual(seen, [{ score: 3 }]);

  const button = doc.createElement('button');
  doc.body.appendChild(button);
  win.addEventListener('bubbled', (ev) => seen.push(['bubbled', ev.detail, ev.target === button]));
  button.dispatchEvent(new win.CustomEvent('bubbled', { detail: 9, bubbles: true }));
  assert.deepEqual(seen[1], ['bubbled', 9, true]);

  const emptyDetail = new win.CustomEvent('plain');
  assert.equal(emptyDetail.detail, null);

  const errorEvent = new win.ErrorEvent('error', { message: 'x', filename: 'f.js', lineno: 3, colno: 4, error: new Error('x') });
  assert.equal(errorEvent.message, 'x');
  assert.equal(errorEvent.filename, 'f.js');
  assert.equal(errorEvent.lineno, 3);
  assert.equal(errorEvent.colno, 4);
  host.dispose();

  class FakeEvent {}
  class FakeCustomEvent {}
  const injected = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    env: { Event: FakeEvent, CustomEvent: FakeCustomEvent },
  });
  assert.equal(injected.window.Event, FakeEvent);
  assert.equal(injected.window.CustomEvent, FakeCustomEvent);
  injected.dispose();

  class OptionEvent {}
  const overridden = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    env: { Event: FakeEvent },
    Event: OptionEvent,
  });
  assert.equal(overridden.window.Event, OptionEvent);
  overridden.dispose();
});

test('console proxy records messages, counts errors/warnings and forwards to env console', () => {
  const forwarded = [];
  const envConsole = {
    log(...args) { forwarded.push(['log', ...args]); },
    info(...args) { forwarded.push(['info', ...args]); },
    warn(...args) { forwarded.push(['warn', ...args]); },
    error(...args) { forwarded.push(['error', ...args]); throw new Error('forward failure'); },
  };
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT, env: { console: envConsole } });
  const c = host.window.console;
  assert.equal(c, host.console);
  c.log('hello', 1);
  c.info('info');
  c.warn('careful');
  assert.throws(() => c.error('bad', 'news'), (err) => Boolean(err && err.name === 'WebHostConsoleError' && err.code === 'WEBHOST_CONSOLE_FORWARD_FAILED'));
  c.debug('detail');
  c.table('dynamic');
  assert.equal(c.entries.length, 6);
  assert.equal(c.messages, c.entries);
  assert.equal(c.errors(), 1);
  assert.equal(c.warnings(), 1);
  assert.deepEqual(c.entries[0].args, ['hello', 1]);
  assert.equal(c.entries[5].level, 'table');
  assert.equal(forwarded.length, 6);
  assert.deepEqual(forwarded[0], ['log', 'hello', 1]);
  assert.deepEqual(forwarded[3], ['error', 'bad', 'news']);
  assert.deepEqual(forwarded[4], ['log', 'detail']);
  assert.deepEqual(forwarded[5], ['log', 'dynamic']);
  c.clear();
  assert.equal(c.entries.length, 0);
  assert.equal(c.errors(), 0);
  host.dispose();
});

test('resize updates viewport properties, dispatches resize events and honors platform viewport', () => {
  const doc = blankDoc();
  const platform = createFakePlatform({ start: 0 });
  platform.getViewport = () => ({ width: 900, height: 500, dpr: 2 });
  const host = createAirWebHost({ doc, platform, scheduler: { now: () => 0 } });
  const win = host.window;
  assert.equal(win.innerWidth, 900);
  assert.equal(win.innerHeight, 500);
  assert.equal(win.devicePixelRatio, 2);
  assert.deepEqual(host.getViewport(), { width: 900, height: 500, dpr: 2 });

  const resizeEvents = [];
  win.addEventListener('resize', (event) => resizeEvents.push(['listener', event.target === win]));
  win.onresize = (event) => resizeEvents.push(['onresize', event.type]);
  const returned = host.resize({ width: 1000, height: 700, devicePixelRatio: 1.5 });
  assert.deepEqual(returned, { width: 1000, height: 700, dpr: 1.5 });
  assert.equal(win.innerWidth, 1000);
  assert.equal(win.innerHeight, 700);
  assert.equal(win.devicePixelRatio, 1.5);
  assert.equal(host.innerWidth, 1000);
  assert.equal(host.innerHeight, 700);
  assert.equal(host.devicePixelRatio, 1.5);
  assert.deepEqual(resizeEvents, [['listener', true], ['onresize', 'resize']]);

  host.resize({ width: 1000, height: 700, dpr: 1.5 });
  assert.equal(resizeEvents.length, 2);

  const unchanged = host.resize({ width: -1, height: Number.NaN });
  assert.deepEqual(unchanged, { width: 1000, height: 700, dpr: 1.5 });
  assert.equal(resizeEvents.length, 2);
  host.dispose();
});

test('dispose restores defaultView, cancels cleanly and rejects new work', () => {
  const doc = createVirtualDocument('previous-view');
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  assert.equal(doc.defaultView, host.window);
  assert.equal(host.disposed, false);
  host.dispose();
  assert.equal(host.disposed, true);
  assert.equal(doc.defaultView, 'previous-view');
  host.dispose();
  assert.equal(host.disposed, true);
  assert.throws(() => host.setTimeout(() => {}, 1), /disposed/);
  assert.throws(() => host.runScripts(), /disposed/);
});

test('window capture listeners run before VNode target and bubble listeners after it', () => {
  const doc = buildDocumentFromHtml('<html><body><div id="wrap"><button id="go">Go</button></div></body></html>');
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  const button = doc.getElementById('go');
  const wrap = doc.getElementById('wrap');
  const log = [];
  win.addEventListener('keydown', function onCapture(event) {
    log.push(['win-capture', event.eventPhase, event.target === button, event.currentTarget === win, this === win]);
  }, true);
  win.addEventListener('keydown', (event) => {
    log.push(['win-bubble', event.eventPhase, event.target === button, event.currentTarget === win]);
  });
  wrap.addEventListener('keydown', (event) => log.push(['wrap-bubble', event.eventPhase]));
  button.addEventListener('keydown', (event) => log.push(['target', event.eventPhase, event.target === button]));
  button.dispatchEvent(new VEvent('keydown', { bubbles: true }));
  assert.deepEqual(log, [
    ['win-capture', EVENT_PHASE.CAPTURING_PHASE, true, true, true],
    ['target', EVENT_PHASE.AT_TARGET, true],
    ['wrap-bubble', EVENT_PHASE.BUBBLING_PHASE],
    ['win-bubble', EVENT_PHASE.BUBBLING_PHASE, true, true],
  ]);
  host.dispose();
});

test('window capture still fires when a descendant stops propagation; non-bubbling events skip window bubble', () => {
  const doc = buildDocumentFromHtml('<html><body><div id="wrap"><button id="go">Go</button></div></body></html>');
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  const button = doc.getElementById('go');
  const log = [];
  win.addEventListener('click', (event) => log.push(['win-capture', event.eventPhase]), true);
  win.addEventListener('click', (event) => log.push(['win-bubble', event.eventPhase]));
  button.addEventListener('click', (event) => {
    log.push(['target', event.eventPhase]);
    event.stopPropagation();
  });
  button.dispatchEvent(new VEvent('click', { bubbles: true }));
  assert.deepEqual(log, [
    ['win-capture', EVENT_PHASE.CAPTURING_PHASE],
    ['target', EVENT_PHASE.AT_TARGET],
  ]);

  const blurLog = [];
  win.addEventListener('blur', (event) => blurLog.push(['win-capture', event.eventPhase, event.bubbles]), true);
  win.addEventListener('blur', (event) => blurLog.push(['win-bubble', event.eventPhase]));
  button.addEventListener('blur', (event) => blurLog.push(['target', event.eventPhase, event.bubbles]));
  button.dispatchEvent(new VEvent('blur', { bubbles: false }));
  assert.deepEqual(blurLog, [
    ['win-capture', EVENT_PHASE.CAPTURING_PHASE, false],
    ['target', EVENT_PHASE.AT_TARGET, false],
  ]);
  host.dispose();
});

test('window listener stopPropagation and stopImmediatePropagation semantics on descendants', () => {
  const doc = buildDocumentFromHtml('<html><body><button id="go">Go</button></body></html>');
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  const button = doc.getElementById('go');

  const captureStop = [];
  win.addEventListener('keydown', (event) => {
    captureStop.push('win-capture-stop');
    event.stopPropagation();
  }, true);
  win.addEventListener('keydown', () => captureStop.push('win-capture-2'), true);
  win.addEventListener('keydown', () => captureStop.push('win-bubble'));
  button.addEventListener('keydown', () => captureStop.push('target'));
  button.dispatchEvent(new VEvent('keydown', { bubbles: true }));
  assert.deepEqual(captureStop, ['win-capture-stop', 'win-capture-2']);

  const sameTarget = [];
  win.addEventListener('bubble', (event) => {
    sameTarget.push('b1');
    event.stopPropagation();
  });
  win.addEventListener('bubble', () => sameTarget.push('b2'));
  button.addEventListener('bubble', () => sameTarget.push('target'));
  button.dispatchEvent(new VEvent('bubble', { bubbles: true }));
  assert.deepEqual(sameTarget, ['target', 'b1', 'b2']);

  const immediate = [];
  win.addEventListener('imm', (event) => {
    immediate.push('b1');
    event.stopImmediatePropagation();
  });
  win.addEventListener('imm', () => immediate.push('b2'));
  button.addEventListener('imm', () => immediate.push('target'));
  button.dispatchEvent(new VEvent('imm', { bubbles: true }));
  assert.deepEqual(immediate, ['target', 'b1']);
  host.dispose();
});

test('window listener errors during VNode bubbling are reported and do not stop dispatch', () => {
  const doc = buildDocumentFromHtml('<html><body><button id="go">Go</button></body></html>');
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  const button = doc.getElementById('go');
  let after = 0;
  win.addEventListener('click', () => { throw new Error('capture listener boom'); }, true);
  win.addEventListener('click', () => { after += 1; });
  button.addEventListener('click', () => { after += 10; });
  button.dispatchEvent(new VEvent('click', { bubbles: true }));
  assert.equal(after, 11);
  assert.equal(host.console.errors(), 1);
  assert.match(String(host.console.entries[0].args[0]), /window event listener threw/);
  host.dispose();
});

test('document-targeted events propagate through window capture and bubble phases', () => {
  const doc = blankDoc();
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  const log = [];
  win.addEventListener('custom', (event) => log.push(['win-capture', event.eventPhase, event.target === doc, event.currentTarget === win]), true);
  doc.addEventListener('custom', (event) => log.push(['doc', event.eventPhase, event.target === doc, event.currentTarget === doc]));
  win.addEventListener('custom', (event) => log.push(['win-bubble', event.eventPhase, event.target === doc, event.currentTarget === win]));
  doc.dispatchEvent(new VEvent('custom', { bubbles: true }));
  assert.deepEqual(log, [
    ['win-capture', EVENT_PHASE.CAPTURING_PHASE, true, true],
    ['doc', EVENT_PHASE.AT_TARGET, true, true],
    ['win-bubble', EVENT_PHASE.BUBBLING_PHASE, true, true],
  ]);

  const blurLog = [];
  win.addEventListener('blur', (event) => blurLog.push(['win-capture', event.eventPhase]), true);
  win.addEventListener('blur', (event) => blurLog.push(['win-bubble', event.eventPhase]));
  doc.addEventListener('blur', (event) => blurLog.push(['doc', event.eventPhase]));
  doc.dispatchEvent(new VEvent('blur', { bubbles: false }));
  assert.deepEqual(blurLog, [
    ['win-capture', EVENT_PHASE.CAPTURING_PHASE],
    ['doc', EVENT_PHASE.AT_TARGET],
  ]);

  const stopLog = [];
  win.addEventListener('stopme', (event) => {
    stopLog.push('win-capture');
    event.stopPropagation();
  }, true);
  doc.addEventListener('stopme', () => stopLog.push('doc'));
  win.addEventListener('stopme', () => stopLog.push('win-bubble'));
  doc.dispatchEvent(new VEvent('stopme', { bubbles: true }));
  assert.deepEqual(stopLog, ['win-capture']);

  const stopAtDoc = [];
  win.addEventListener('docstop', () => stopAtDoc.push('win-capture'), true);
  doc.addEventListener('docstop', (event) => {
    stopAtDoc.push('doc');
    event.stopPropagation();
  });
  win.addEventListener('docstop', () => stopAtDoc.push('win-bubble'));
  doc.dispatchEvent(new VEvent('docstop', { bubbles: true }));
  assert.deepEqual(stopAtDoc, ['win-capture', 'doc']);
  host.dispose();
});

test('direct window dispatch runs capture and bubble listeners at AT_TARGET in registration order', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  const log = [];
  win.addEventListener('direct', (event) => log.push(['first', event.eventPhase, event.target === win, event.currentTarget === win]));
  win.addEventListener('direct', (event) => log.push(['second', event.eventPhase]), true);
  win.dispatchEvent(new VEvent('direct', { bubbles: true }));
  assert.deepEqual(log, [
    ['first', EVENT_PHASE.AT_TARGET, true, true],
    ['second', EVENT_PHASE.AT_TARGET],
  ]);
  host.dispose();
});

test('embedded parent proxy captures postMessage, close is callable and embedded detection works', () => {
  const posted = [];
  const closeCalls = [];
  const host = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    onPostMessage: (message, targetOrigin) => posted.push([message, targetOrigin]),
    onClose: () => closeCalls.push('closed'),
  });
  const win = host.window;
  const embedded = win.parent !== win;
  assert.equal(embedded, true);
  assert.equal(win.top !== win, true);

  if (embedded) win.parent.postMessage({ type: 'lowpoly:ready', score: 3 }, '*');
  assert.deepEqual(posted, [[{ type: 'lowpoly:ready', score: 3 }, '*']]);
  assert.equal(host.postedMessages.length, 1);
  assert.deepEqual(host.postedMessages[0].message, { type: 'lowpoly:ready', score: 3 });
  assert.equal(host.postedMessages[0].targetOrigin, '*');
  assert.equal(typeof host.postedMessages[0].at, 'number');

  win.top.postMessage({ type: 'lowpoly:exit' }, 'https://hub.example');
  win.parent.postMessage('default-origin');
  assert.equal(host.postedMessages.length, 3);
  assert.equal(host.postedMessages[1].message.type, 'lowpoly:exit');
  assert.equal(host.postedMessages[1].targetOrigin, 'https://hub.example');
  assert.equal(host.postedMessages[2].targetOrigin, '*');
  assert.deepEqual(posted.slice(1), [
    [{ type: 'lowpoly:exit' }, 'https://hub.example'],
    ['default-origin', '*'],
  ]);

  assert.equal(win.closed, false);
  assert.equal(host.closed, false);
  win.close();
  assert.equal(win.closed, true);
  assert.equal(host.closed, true);
  win.close();
  host.close();
  assert.deepEqual(closeCalls, ['closed']);
  host.dispose();

  const envPosted = [];
  const viaEnv = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    env: { postMessage: (message, origin) => envPosted.push([message, origin]) },
  });
  viaEnv.window.parent.postMessage({ type: 'lowpoly:exit' }, '*');
  assert.deepEqual(envPosted, [[{ type: 'lowpoly:exit' }, '*']]);
  viaEnv.dispose();
});

test('window.postMessage delivers a message event asynchronously to listeners and onmessage', () => {
  const platform = createFakePlatform({ start: 0 });
  const host = createAirWebHost({ doc: blankDoc(), platform, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  const seen = [];
  win.addEventListener('message', (event) => seen.push(['listener', event.data, event.origin, event.source === win]));
  win.onmessage = (event) => seen.push(['onmessage', event.data, event.origin]);
  win.postMessage({ hello: 1 }, '*');
  assert.deepEqual(seen, []);
  assert.equal(host.selfMessages.length, 1);
  assert.equal(host.selfMessages[0].targetOrigin, '*');
  const delivered = platform.runFrames();
  assert.equal(delivered, 1);
  assert.deepEqual(seen, [
    ['listener', { hello: 1 }, '*', true],
    ['onmessage', { hello: 1 }, '*'],
  ]);
  host.dispose();
});

test('window exposes URLSearchParams over location.search and sessionStorage', () => {
  const host = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    baseUrl: 'https://example.com/game/index.html?mode=coop&name=%E4%B8%AD%E6%96%87&tag=a+b',
  });
  const win = host.window;
  assert.equal(win.URLSearchParams, host.URLSearchParams);
  const params = new win.URLSearchParams(win.location.search);
  assert.equal(params.has('mode'), true);
  assert.equal(params.get('mode'), 'coop');
  assert.equal(params.get('name'), '中文');
  assert.equal(params.get('tag'), 'a b');
  assert.equal(params.size, 3);

  const session = win.sessionStorage;
  assert.equal(host.sessionStorage, session);
  assert.notEqual(session, host.localStorage);
  assert.equal(session.length, 0);
  session.setItem('level', 4);
  assert.equal(session.getItem('level'), '4');
  assert.equal(host.localStorage.getItem('level'), null);
  session.removeItem('level');
  assert.equal(session.length, 0);
  host.dispose();

  class FakeSearchParams {}
  const injected = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    env: { URLSearchParams: FakeSearchParams, sessionStorage: { seed: 'yes' } },
  });
  assert.equal(injected.window.URLSearchParams, FakeSearchParams);
  assert.equal(injected.sessionStorage.getItem('seed'), 'yes');
  injected.dispose();
});

test('injected Event and ErrorEvent constructors are used for resize, popstate and error dispatch', async () => {
  class BaseEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.defaultPrevented = false;
    }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    stopPropagation() { this._stop = true; }
    stopImmediatePropagation() { this._stop = true; this._stopImmediate = true; }
  }
  class MyErrorEvent extends BaseEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.message = init.message;
      this.filename = init.filename;
      this.lineno = init.lineno;
      this.colno = init.colno;
      this.error = init.error;
    }
  }
  const doc = buildDocumentFromHtml('<html><body><script>THROW</script></body></html>');
  const host = createAirWebHost({
    doc,
    viewport: DEFAULT_VIEWPORT,
    baseUrl: 'https://example.com/game/index.html',
    Event: BaseEvent,
    ErrorEvent: MyErrorEvent,
    evaluator: () => { throw new Error('custom ctor boom'); },
  });
  const win = host.window;
  assert.equal(win.Event, BaseEvent);
  assert.equal(win.ErrorEvent, MyErrorEvent);

  const resizeEvents = [];
  win.addEventListener('resize', (event) => resizeEvents.push([event instanceof BaseEvent, event.type]));
  host.resize({ width: 640, height: 480, dpr: 1 });
  assert.deepEqual(resizeEvents, [[true, 'resize']]);

  const popStates = [];
  win.addEventListener('popstate', (event) => popStates.push([event instanceof BaseEvent, event.state]));
  host.history.pushState({ step: 1 }, '', 'step1.html');
  host.history.back();
  assert.deepEqual(popStates, [[true, null]]);

  const errorEvents = [];
  win.addEventListener('error', (event) => errorEvents.push([
    event instanceof MyErrorEvent,
    event.message,
    event.filename,
    event.error && event.error.message,
  ]));
  const summary = await host.runScripts();
  assert.equal(summary.failed, 1);
  assert.equal(errorEvents.length, 1);
  assert.deepEqual(errorEvents[0], [
    true,
    'custom ctor boom',
    'https://example.com/game/index.html',
    'custom ctor boom',
  ]);
  host.dispose();
});

test('location assign/replace/href navigation stays consistent with the history stack', () => {
  const host = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    baseUrl: 'https://example.com/app/start.html',
  });
  const loc = host.location;
  const hist = host.history;
  assert.equal(hist.length, 1);
  hist.pushState({ step: 1 }, '', 'pushed.html?x=1');
  assert.equal(hist.length, 2);
  assert.equal(loc.href, 'https://example.com/app/pushed.html?x=1');

  loc.assign('assigned.html');
  assert.equal(loc.href, 'https://example.com/app/assigned.html');
  assert.equal(hist.length, 3);
  assert.equal(hist.state, null);

  loc.replace('replaced.html?r=1');
  assert.equal(loc.href, 'https://example.com/app/replaced.html?r=1');
  assert.equal(hist.length, 3);
  assert.equal(hist.state, null);

  hist.back();
  assert.equal(loc.href, 'https://example.com/app/pushed.html?x=1');
  assert.deepEqual(hist.state, { step: 1 });
  hist.back();
  assert.equal(loc.href, 'https://example.com/app/start.html');
  assert.equal(hist.state, null);

  loc.href = 'via-href.html';
  assert.equal(loc.href, 'https://example.com/app/via-href.html');
  assert.equal(hist.length, 2);
  assert.equal(hist.state, null);
  hist.back();
  assert.equal(loc.href, 'https://example.com/app/start.html');

  loc.assign('branch.html');
  loc.assign('branch2.html');
  assert.equal(hist.length, 3);
  hist.back();
  assert.equal(loc.href, 'https://example.com/app/branch.html');
  hist.forward();
  assert.equal(loc.href, 'https://example.com/app/branch2.html');
  host.dispose();
});

test('postMessage without a timer source delivers asynchronously via microtask', async () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  assert.equal(hasTimerSourceOf(win), false);
  const order = [];
  win.addEventListener('message', (event) => order.push(['listener', event.data]));
  win.onmessage = (event) => order.push(['onmessage', event.data]);
  win.postMessage('m1', '*');
  order.push('after-postMessage');
  assert.deepEqual(order, ['after-postMessage']);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(order, ['after-postMessage', ['listener', 'm1'], ['onmessage', 'm1']]);
  assert.equal(host.selfMessages.length, 1);
  host.dispose();
});

function hasTimerSourceOf(win) {
  return typeof win.requestAnimationFrame === 'function';
}

test('bare host does not advertise requestAnimationFrame and dirty batches stay manual', () => {
  const doc = blankDoc();
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  assert.equal(win.requestAnimationFrame, undefined);
  assert.equal(win.cancelAnimationFrame, undefined);
  const batches = [];
  const unsubscribe = doc.onDirtyBatch((batch) => batches.push(batch));
  doc.body.setAttribute('data-x', '1');
  assert.equal(doc._deliveryScheduled, false);
  assert.deepEqual(batches, []);
  assert.equal(host.pendingTimers(), 0);
  const flushed = doc.flushDirtyBatch();
  assert.equal(batches.length, 1);
  assert.equal(flushed.length, 1);
  unsubscribe();
  host.dispose();
});

test('window listener re-dispatching the in-flight document event throws instead of recursing', () => {
  const doc = blankDoc();
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  const phases = [];
  let captureCalls = 0;
  let bubbleCalls = 0;
  let reentryErrors = [];
  win.addEventListener('loop', (event) => {
    captureCalls += 1;
    phases.push(['capture', event._inDispatch, event.eventPhase]);
    try {
      doc.dispatchEvent(event);
    } catch (err) {
      reentryErrors.push(err);
    }
  }, true);
  doc.addEventListener('loop', (event) => {
    phases.push(['target', event._inDispatch, event.eventPhase]);
  });
  win.addEventListener('loop', (event) => {
    bubbleCalls += 1;
    phases.push(['bubble', event._inDispatch, event.eventPhase]);
    try {
      doc.dispatchEvent(event);
    } catch (err) {
      reentryErrors.push(err);
    }
  });
  const event = new VEvent('loop', { bubbles: true });
  const result = doc.dispatchEvent(event);
  assert.equal(result, true);
  assert.equal(captureCalls, 1);
  assert.equal(bubbleCalls, 1);
  assert.equal(reentryErrors.length, 2);
  for (const err of reentryErrors) {
    assert.ok(err instanceof TypeError);
    assert.match(err.message, /already being dispatched/);
  }
  assert.deepEqual(phases, [
    ['capture', true, EVENT_PHASE.CAPTURING_PHASE],
    ['target', true, EVENT_PHASE.AT_TARGET],
    ['bubble', true, EVENT_PHASE.BUBBLING_PHASE],
  ]);
  assert.equal(event._inDispatch, false);

  const freshLog = [];
  let freshDispatched = false;
  win.addEventListener('fresh', (e) => freshLog.push(['win', e.detail]));
  doc.addEventListener('fresh', (e) => {
    freshLog.push(['doc', e.detail]);
    if (!freshDispatched) {
      freshDispatched = true;
      doc.dispatchEvent(new VCustomEvent('fresh', { bubbles: true, detail: 'inner' }));
    }
  });
  doc.dispatchEvent(new VCustomEvent('fresh', { bubbles: true, detail: 'outer' }));
  assert.deepEqual(freshLog, [
    ['doc', 'outer'],
    ['doc', 'inner'],
    ['win', 'inner'],
    ['win', 'outer'],
  ]);
  host.dispose();
});

test('dispose clears tracked media queries and restores document hooks', () => {
  const doc = blankDoc();
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 } });
  assert.equal(Object.prototype.hasOwnProperty.call(doc, 'dispatchEvent'), true);
  const mql = host.matchMedia('(min-width: 700px)');
  const changes = [];
  mql.addEventListener('change', (event) => changes.push(event.matches));
  assert.equal(mql.matches, true);
  host.dispose();
  assert.equal(Object.prototype.hasOwnProperty.call(doc, 'dispatchEvent'), false);
  assert.equal(typeof doc.dispatchEvent, 'function');
  host.resize({ width: 400, height: 600, dpr: 1 });
  assert.equal(mql.matches, true);
  assert.deepEqual(changes, []);
});

test('M787: window exposes a virtual-element-safe ResizeObserver (fruit-ninja boot shape)', async () => {
  const doc = buildDocumentFromHtml('<html><body><div id="app"></div></body></html>');
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  const app = doc.getElementById('app');
  assert.equal(typeof win.ResizeObserver, 'function');
  assert.equal(win.ResizeObserver.name, 'ResizeObserver');
  assert.equal(host.ResizeObserver, win.ResizeObserver);

  const calls = [];
  let afterObserve = false;
  const ro = new win.ResizeObserver((entries, observer) => {
    calls.push({ entries, observer });
  });
  assert.doesNotThrow(() => ro.observe(app), 'observe(virtual app) must not abort boot');
  afterObserve = true;
  assert.equal(afterObserve, true, 'execution continues past observe()');
  assert.equal(calls.length, 0, 'initial entry is asynchronous');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].observer, ro);
  assert.equal(calls[0].entries.length, 1);
  assert.equal(calls[0].entries[0].target, app);
  assert.equal(calls[0].entries[0].contentRect.width, 0, 'unlaid-out virtual element reports 0x0');
  assert.deepEqual(calls[0].entries[0].contentBoxSize, [{ inlineSize: 0, blockSize: 0 }]);
  assert.deepEqual(calls[0].entries[0].borderBoxSize, [{ inlineSize: 0, blockSize: 0 }]);

  // Duplicate observe is a no-op (single initial entry).
  ro.observe(app);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls.length, 1);

  // Spec misuse still throws; unknown targets are safe no-ops.
  assert.throws(() => new win.ResizeObserver('not a function'), TypeError);
  assert.throws(() => ro.observe(null), TypeError);
  assert.throws(() => ro.observe(42), TypeError);
  assert.doesNotThrow(() => ro.unobserve(null));
  assert.doesNotThrow(() => ro.unobserve({ nodeType: 1 }));

  // unobserve/disconnect stop reports.
  ro.unobserve(app);
  host.resize({ width: 801, height: 600, dpr: 1 });
  assert.equal(calls.length, 1, 'unobserved target never reports again');
  ro.disconnect();
  assert.doesNotThrow(() => ro.disconnect());
  host.dispose();
});

test('M787: virtual ResizeObserver reports size changes on host resize and stays silent when unchanged', async () => {
  const doc = buildDocumentFromHtml('<html><body><div id="app"></div></body></html>');
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 } });
  const win = host.window;
  const app = doc.getElementById('app');
  let width = 800;
  let height = 600;
  app.getBoundingClientRect = () => ({
    x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, width, height,
  });

  const calls = [];
  const ro = new win.ResizeObserver((entries) => {
    calls.push(entries.map((e) => [e.contentRect.width, e.contentRect.height]));
  });
  ro.observe(app);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls, [[[800, 600]]]);

  host.resize({ width: 800, height: 600, dpr: 1 });
  assert.deepEqual(calls, [[[800, 600]]], 'no-change host resize stays silent');

  width = 1024;
  height = 768;
  host.resize({ width: 1024, height: 768, dpr: 1 });
  assert.deepEqual(calls, [[[800, 600]], [[1024, 768]]], 'size change reported once');

  host.resize({ width: 1024, height: 768, dpr: 1 });
  host.resize({ width: 900, height: 700, dpr: 1 });
  assert.deepEqual(calls, [[[800, 600]], [[1024, 768]]], 'stable size stays silent');
  ro.disconnect();
  host.dispose();
});

test('M787: native elements still work through an injected native ResizeObserver', async () => {
  const nativeTargets = new Set();
  const instances = [];
  class BrandCheckingResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.observed = new Set();
      this.unobserved = [];
      this.disconnectCalls = 0;
      instances.push(this);
    }
    observe(target, options) {
      if (!nativeTargets.has(target)) {
        throw new TypeError("Failed to execute 'observe' on 'ResizeObserver': parameter 1 is not of type 'Element'.");
      }
      this.observedTarget = target;
      this.observedOptions = options;
      this.observed.add(target);
    }
    unobserve(target) {
      this.unobserved.push(target);
      this.observed.delete(target);
    }
    disconnect() {
      this.disconnectCalls += 1;
      this.observed.clear();
    }
    deliver(entries) { this.callback(entries, this); }
  }

  const doc = buildDocumentFromHtml('<html><body><div id="app"></div></body></html>');
  const realEl = {
    nodeType: 1,
    ownerDocument: { nodeType: 9 },
    getBoundingClientRect() { return { x: 0, y: 0, top: 0, left: 0, right: 320, bottom: 240, width: 320, height: 240 }; },
  };
  nativeTargets.add(realEl);

  const host = createAirWebHost({
    doc,
    viewport: DEFAULT_VIEWPORT,
    env: { ResizeObserver: BrandCheckingResizeObserver },
  });
  const win = host.window;
  assert.notEqual(win.ResizeObserver, BrandCheckingResizeObserver, 'window receives the wrapper');
  assert.equal(win.ResizeObserver.name, 'ResizeObserver');

  const calls = [];
  const ro = new win.ResizeObserver((entries, observer) => calls.push({ entries, observer }));
  ro.observe(realEl, { box: 'content-box' });
  assert.equal(instances.length, 1, 'one native observer created lazily');
  assert.equal(instances[0].observedTarget, realEl);
  assert.deepEqual(instances[0].observedOptions, { box: 'content-box' });

  const nativeEntries = [{ target: realEl, contentRect: { width: 320, height: 240 } }];
  instances[0].deliver(nativeEntries);
  assert.equal(calls.length, 1, 'native entries reach the game callback');
  assert.equal(calls[0].entries, nativeEntries, 'entries pass through by identity');
  assert.equal(calls[0].observer, ro, 'observer argument is the wrapper');

  // A native-rejected foreign target fails closed with no virtual fallback.
  const foreign = {
    nodeType: 1,
    ownerDocument: { nodeType: 9 },
    _width: 640,
    _height: 480,
    getBoundingClientRect() {
      return { x: 0, y: 0, top: 0, left: 0, right: this._width, bottom: this._height, width: this._width, height: this._height };
    },
  };
  const foreignCalls = [];
  const ro2 = new win.ResizeObserver((entries) => foreignCalls.push(entries));
  assert.throws(
    () => ro2.observe(foreign),
    (err) => err instanceof TypeError && err.message.includes("parameter 1 is not of type 'Element'"),
  );
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(foreignCalls.length, 0, 'native rejection never delivers a virtual fallback entry');
  assert.equal(ro2._nativeTargets.has(foreign), false);
  assert.equal(ro2._native, null, 'failed native subscription is cleaned up');

  ro.unobserve(realEl);
  assert.deepEqual(instances[0].unobserved, [realEl]);
  assert.equal(instances[0].disconnectCalls, 1, 'last native unobserve disconnects native');
  ro.disconnect();
  ro2.disconnect();
  host.dispose();
});

test('M787: dispose disconnects ResizeObservers and suppresses pending reports', async () => {
  const doc = buildDocumentFromHtml('<html><body><div id="app"></div></body></html>');
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  const app = doc.getElementById('app');
  let count = 0;
  const ro = new win.ResizeObserver(() => { count += 1; });
  ro.observe(app);
  host.dispose();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(count, 0, 'pending initial entry is suppressed after dispose');
  assert.doesNotThrow(() => ro.observe(app), 'observe after dispose is a safe no-op');
  assert.doesNotThrow(() => ro.unobserve(app));
  assert.doesNotThrow(() => ro.disconnect());
});

test('M787: disconnect then re-observe resumes virtual size-change reporting', async () => {
  const doc = buildDocumentFromHtml('<html><body><div id="app"></div></body></html>');
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 } });
  const win = host.window;
  const app = doc.getElementById('app');
  let width = 100;
  let height = 100;
  app.getBoundingClientRect = () => ({
    x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, width, height,
  });

  const calls = [];
  const ro = new win.ResizeObserver((entries) => {
    calls.push(entries.map((e) => [e.contentRect.width, e.contentRect.height]));
  });
  ro.observe(app);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls, [[[100, 100]]]);

  ro.disconnect();
  width = 150;
  height = 150;
  host.resize({ width: 150, height: 150, dpr: 1 });
  assert.deepEqual(calls, [[[100, 100]]], 'disconnected observer stays silent');

  ro.observe(app);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls, [[[100, 100]], [[150, 150]]], 're-observe delivers a fresh initial entry');

  width = 200;
  height = 200;
  host.resize({ width: 200, height: 200, dpr: 1 });
  assert.deepEqual(
    calls,
    [[[100, 100]], [[150, 150]], [[200, 200]]],
    'host resize after re-observe reports again (M787 r1 P1)',
  );

  ro.disconnect();
  host.dispose();
});

test('M787: host resize before the initial microtask does not double-report the same size', async () => {
  const doc = buildDocumentFromHtml('<html><body><div id="app"></div></body></html>');
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 } });
  const win = host.window;
  const app = doc.getElementById('app');
  let width = 100;
  let height = 100;
  app.getBoundingClientRect = () => ({
    x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, width, height,
  });

  const calls = [];
  const ro = new win.ResizeObserver((entries) => {
    calls.push(entries.map((e) => [e.contentRect.width, e.contentRect.height]));
  });
  ro.observe(app);
  width = 200;
  height = 200;
  host.resize({ width: 200, height: 200, dpr: 1 });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls, [[[200, 200]]], 'resize-time entry alone, no duplicate pending initial');

  ro.disconnect();
  host.dispose();
});
