import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

function blankDoc(html = '<html><head></head><body></body></html>') {
  return buildDocumentFromHtml(html);
}

const DEFAULT_VIEWPORT = { width: 800, height: 600, dpr: 1 };

test('hostOptions/env overrides win over realm fallbacks', () => {
  class FakeURL {}
  class FakeTextEncoder {}
  class FakeAbortController {}
  const fakeAtob = () => 'fake-atob';
  const host = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    URL: FakeURL,
    env: { TextEncoder: FakeTextEncoder, AbortController: FakeAbortController, atob: fakeAtob },
  });
  const win = host.window;
  assert.equal(win.URL, FakeURL);
  assert.equal(win.TextEncoder, FakeTextEncoder);
  assert.equal(win.AbortController, FakeAbortController);
  assert.equal(win.atob, fakeAtob);
  assert.equal(host.URL, FakeURL);
  assert.equal(host.TextEncoder, FakeTextEncoder);
  host.dispose();

  class OptionTextEncoder {}
  const overridden = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    TextEncoder: OptionTextEncoder,
    env: { TextEncoder: FakeTextEncoder },
  });
  assert.equal(overridden.window.TextEncoder, OptionTextEncoder);
  overridden.dispose();
});

test('hostile options getters do not break host creation and fall back to realm globals', () => {
  const hostileOptions = { doc: blankDoc(), viewport: DEFAULT_VIEWPORT };
  for (const key of ['URL', 'TextEncoder', 'AbortController', 'atob', 'fetch']) {
    Object.defineProperty(hostileOptions, key, {
      enumerable: true,
      get() { throw new Error('hostile ' + key); },
    });
  }
  let host;
  assert.doesNotThrow(() => {
    host = createAirWebHost(hostileOptions);
  });
  assert.equal(typeof host.window.URL, 'function');
  assert.equal(typeof host.window.TextEncoder, 'function');
  assert.equal(typeof host.window.AbortController, 'function');
  // Hostile fetch getter resolves to no injected fetch.
  assert.equal(host.window.fetch, undefined);
  host.dispose();
});

test('fetch is exposed only when injected (options > env > platform), never auto-installed', () => {
  const bare = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  assert.equal(bare.window.fetch, undefined);
  bare.dispose();

  const calls = [];
  const viaOptions = async (url) => { calls.push(['options', url]); return { ok: true }; };
  const viaEnv = async (url) => { calls.push(['env', url]); return { ok: true }; };
  const viaPlatform = async (url) => { calls.push(['platform', url]); return { ok: true }; };

  const hostOptions = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    fetch: viaOptions,
    env: { fetch: viaEnv },
    platform: { fetch: viaPlatform },
  });
  assert.equal(hostOptions.window.fetch, viaOptions);
  hostOptions.dispose();

  const hostEnv = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    env: { fetch: viaEnv },
    platform: { fetch: viaPlatform },
  });
  assert.equal(hostEnv.window.fetch, viaEnv);
  hostEnv.dispose();

  const hostPlatform = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    platform: { fetch: viaPlatform },
  });
  assert.equal(hostPlatform.window.fetch, viaPlatform);
  hostPlatform.dispose();
  assert.deepEqual(calls, [], 'exposing fetch must not invoke it');
});

test('globalThis realm references are unchanged by host creation', () => {
  const before = {
    URL: globalThis.URL,
    URLSearchParams: globalThis.URLSearchParams,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    AbortController: globalThis.AbortController,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    fetch: globalThis.fetch,
  };
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  assert.equal(host.window.URL, before.URL);
  assert.equal(host.window.TextEncoder, before.TextEncoder);
  assert.equal(host.window.TextDecoder, before.TextDecoder);
  assert.equal(host.window.AbortController, before.AbortController);
  assert.equal(host.window.atob, before.atob);
  assert.equal(host.window.btoa, before.btoa);
  host.dispose();
  assert.equal(globalThis.URL, before.URL);
  assert.equal(globalThis.URLSearchParams, before.URLSearchParams);
  assert.equal(globalThis.TextEncoder, before.TextEncoder);
  assert.equal(globalThis.TextDecoder, before.TextDecoder);
  assert.equal(globalThis.AbortController, before.AbortController);
  assert.equal(globalThis.atob, before.atob);
  assert.equal(globalThis.btoa, before.btoa);
  assert.equal(globalThis.fetch, before.fetch);
});

test('virtual window exposes no Node internals', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  assert.equal('process' in win, false);
  assert.equal('require' in win, false);
  assert.equal('module' in win, false);
  assert.equal('Buffer' in win, false);
  assert.equal(win.process, undefined);
  assert.equal(win.require, undefined);
  host.dispose();
});
