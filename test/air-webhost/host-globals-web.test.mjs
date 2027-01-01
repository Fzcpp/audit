import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

function blankDoc(html = '<html><head></head><body></body></html>') {
  return buildDocumentFromHtml(html);
}

const DEFAULT_VIEWPORT = { width: 800, height: 600, dpr: 1 };

test('virtual window has working URL and URLSearchParams by reference', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  assert.equal(typeof win.URL, 'function');
  const url = new win.URL('https://example.com/a?x=1');
  assert.equal(url.searchParams.get('x'), '1');
  assert.equal(url.href, 'https://example.com/a?x=1');
  assert.equal(typeof win.URLSearchParams, 'function');
  assert.equal(new win.URLSearchParams({ a: '1' }).toString(), 'a=1');
  assert.equal(new win.URLSearchParams('?a=1&b=two').get('b'), 'two');
  host.dispose();
});

test('TextEncoder/TextDecoder UTF-8 roundtrip including CJK', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  assert.equal(typeof win.TextEncoder, 'function');
  assert.equal(typeof win.TextDecoder, 'function');
  const encoder = new win.TextEncoder();
  const decoder = new win.TextDecoder();
  const bytes = encoder.encode('hello 世界 🎮');
  assert.equal(decoder.decode(bytes), 'hello 世界 🎮');
  assert.equal(encoder.encoding, 'utf-8');
  host.dispose();
});

test('atob/btoa work, unicode-safe pattern works, invalid base64 throws InvalidCharacterError', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  assert.equal(typeof win.atob, 'function');
  assert.equal(typeof win.btoa, 'function');
  assert.equal(win.atob(win.btoa('hello')), 'hello');
  // Unicode-safe pattern: UTF-8 bytes -> binary string -> btoa, and back.
  const bytes = new win.TextEncoder().encode('hello 世界');
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = win.btoa(binary);
  const decodedBinary = win.atob(encoded);
  const decodedBytes = Uint8Array.from(decodedBinary, (ch) => ch.charCodeAt(0));
  assert.equal(new win.TextDecoder().decode(decodedBytes), 'hello 世界');
  assert.throws(
    () => win.atob('!!!not-base64!!!'),
    (err) => err && err.name === 'InvalidCharacterError',
  );
  assert.throws(
    () => win.btoa('世界'),
    (err) => err && err.name === 'InvalidCharacterError',
  );
  host.dispose();
});

test('AbortController abort fires signal listener and sets aborted', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  assert.equal(typeof win.AbortController, 'function');
  assert.equal(typeof win.AbortSignal, 'function');
  const controller = new win.AbortController();
  assert.equal(controller.signal.aborted, false);
  assert.equal(controller.signal instanceof win.AbortSignal, true);
  let fired = 0;
  controller.signal.addEventListener('abort', () => { fired += 1; });
  controller.abort();
  assert.equal(fired, 1);
  assert.equal(controller.signal.aborted, true);
  assert.equal(controller.signal.reason && controller.signal.reason.name, 'AbortError');
  host.dispose();
});
