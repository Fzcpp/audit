import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as urlMod from '../../src/air-webhost/url.mjs';
import {
  VURL,
  VURLSearchParams,
  createBlobUrlRegistry,
  createURLConstructor,
  parseUrl,
  resolveUrl,
} from '../../src/air-webhost/url.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const MODULE_REL = 'src/air-webhost/url.mjs';

const EXPECTED_EXPORTS = [
  'VURL',
  'VURLSearchParams',
  'createBlobUrlRegistry',
  'createURLConstructor',
  'defaultBaseHref',
  'encodeUrlText',
  'parseUrl',
  'resolveUrl',
];

function isTypedCause(code, cause) {
  return (err) => err instanceof TypeError
    && err.code === code
    && err.cause === cause;
}

test('file hygiene, explicit export key/arity parity and concrete URL behavior', () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  const currentSource = readFileSync(new URL(`../../${MODULE_REL}`, import.meta.url), 'utf8');
  assert.equal(currentSource.includes('\r'), false, 'pure LF line endings');
  assert.equal(currentSource.includes('node:'), false, 'zero node: imports in src');
  assert.deepEqual(Object.keys(urlMod).sort(), EXPECTED_EXPORTS, 'export keys unchanged');

  const expectedArity = {
    defaultBaseHref: 0,
    encodeUrlText: 2,
    parseUrl: 1,
    resolveUrl: 2,
    createBlobUrlRegistry: 1,
    createURLConstructor: 1,
  };
  for (const [name, arity] of Object.entries(expectedArity)) {
    assert.equal(urlMod[name].length, arity, `${name}.length === ${arity}`);
  }
  assert.equal(VURL.length, 2, 'VURL.length === 2');
  assert.equal(VURLSearchParams.length, 1, 'VURLSearchParams.length === 1');
  assert.equal(VURL.canParse.length, 2, 'VURL.canParse.length === 2');
  assert.equal(VURL.parse.length, 2, 'VURL.parse.length === 2');

  assert.equal(urlMod.defaultBaseHref(), 'http://localhost/');
  assert.equal(urlMod.encodeUrlText('a b/中', 'path'), 'a%20b/%E4%B8%AD');
  assert.equal(urlMod.encodeUrlText("a'b", 'special-query'), 'a%27b');
  assert.equal(urlMod.encodeUrlText("a'b", 'query'), "a'b");
  assert.equal(urlMod.encodeUrlText('a b', 'opaque'), 'a b');
  assert.throws(() => urlMod.encodeUrlText(Symbol('s'), 'path'), TypeError);

  const parsed = parseUrl('HTTP://User:pw@Example.COM:80/a/b/../c?x=1#frag');
  assert.equal(parsed.href, 'http://User:pw@example.com/a/c?x=1#frag');
  assert.equal(parsed.protocol, 'http:');
  assert.equal(parsed.hostname, 'example.com');
  assert.equal(parsed.port, '');
  assert.equal(parsed.username, 'User');
  assert.equal(parsed.password, 'pw');
  assert.equal(parsed.pathname, '/a/c');
  assert.equal(parsed.search, '?x=1');
  assert.equal(parsed.hash, '#frag');
  assert.equal(parsed.origin, 'http://example.com');
  assert.equal(parsed.isOpaquePath, false);
  assert.equal(parseUrl('https://example.com:70000/'), null, 'port overflow rejected');
  assert.equal(parseUrl('https://[]/'), null, 'empty IPv6 brackets rejected');
  assert.equal(parseUrl('no-scheme'), null);
  assert.equal(parseUrl('::bad'), null);

  const u = new VURL('https://example.com/a/b');
  u.searchParams.set('q', 'x y');
  assert.equal(u.href, 'https://example.com/a/b?q=x+y');
  assert.equal(u.origin, 'https://example.com');
  assert.equal(u.toJSON(), u.href);
});

test('mutation negative: URL.parse and URL.canParse never swallow throwing toString/href getters into null/false', () => {
  const boom = new Error('host-to-string-boom');
  let fallbackValueRead = 0;
  const hostileInput = {
    toString() { throw boom; },
    get fallback() { fallbackValueRead += 1; return 'https://fallback.invalid/'; },
  };
  assert.throws(() => VURL.parse(hostileInput), (err) => err === boom);
  assert.throws(() => VURL.canParse(hostileInput), (err) => err === boom);
  const { URL } = createURLConstructor();
  assert.throws(() => URL.parse(hostileInput), (err) => err === boom);
  assert.throws(() => URL.canParse(hostileInput), (err) => err === boom);

  const hrefBoom = new Error('href-getter-boom');
  const hostileVURL = new VURL('https://real.example/path');
  Object.defineProperty(hostileVURL, 'href', { get() { throw hrefBoom; } });
  assert.throws(() => VURL.parse(hostileVURL), (err) => err === hrefBoom);
  assert.throws(() => VURL.canParse(hostileVURL), (err) => err === hrefBoom);
  assert.throws(() => URL.parse(hostileVURL), (err) => err === hrefBoom);
  assert.throws(() => URL.canParse(hostileVURL), (err) => err === hrefBoom);
  assert.equal(fallbackValueRead, 0, 'fallback property never read');

  assert.equal(VURL.parse('::bad'), null, 'genuine parse failure still returns null per WHATWG URL.parse');
  assert.equal(VURL.canParse('::bad'), false, 'genuine parse failure still returns false per WHATWG URL.canParse');
});

test('mutation negative: blob hooks and invalid resolveUrl base fail closed with typed code+cause and no fallback', () => {
  const registerBoom = new Error('register-hook-boom');
  const revokeBoom = new Error('revoke-hook-boom');
  const resolveBoom = new Error('resolve-hook-boom');
  const blob = new Blob(['x']);

  let localStoreFallbackWrites = 0;
  let localStoreFallbackDeletes = 0;
  const reg = createBlobUrlRegistry({
    registerBlobUrl() { throw registerBoom; },
    revokeBlobUrl() { throw revokeBoom; },
    resolveBlobUrl() { throw resolveBoom; },
  });
  const originalSet = reg.store.set.bind(reg.store);
  const originalDelete = reg.store.delete.bind(reg.store);
  reg.store.set = (...args) => { localStoreFallbackWrites += 1; return originalSet(...args); };
  reg.store.delete = (...args) => { localStoreFallbackDeletes += 1; return originalDelete(...args); };

  assert.throws(() => reg.createObjectURL(blob), isTypedCause('ERR_BLOB_REGISTER_HOOK_FAILED', registerBoom));
  assert.equal(reg.store.size, 0, 'failed register hook never populates local store');
  assert.equal(localStoreFallbackWrites, 0, 'local store fallback write never invoked on hook failure');

  reg.store.set = originalSet;
  reg.store.set('blob:nodedata:kept', blob);
  reg.store.delete = (...args) => { localStoreFallbackDeletes += 1; return originalDelete(...args); };
  assert.throws(() => reg.revokeObjectURL('blob:nodedata:kept'), isTypedCause('ERR_BLOB_REVOKE_HOOK_FAILED', revokeBoom));
  assert.equal(originalSet && reg.store.get('blob:nodedata:kept'), blob, 'failed revoke hook never deletes local entry');
  assert.equal(localStoreFallbackDeletes, 0, 'local store fallback delete never invoked on hook failure');

  assert.throws(() => reg.resolveBlobUrl('blob:nodedata:unknown'), isTypedCause('ERR_BLOB_RESOLVE_HOOK_FAILED', resolveBoom));

  const baseBoom = new Error('base-to-string-boom');
  assert.throws(
    () => resolveUrl('x', { toString() { throw baseBoom; } }),
    (err) => err === baseBoom,
  );
  for (const invalidBase of ['http://', 'http://exa mple.com/']) {
    assert.throws(() => resolveUrl('x', invalidBase), (err) => err instanceof TypeError && err.code === 'ERR_INVALID_URL_BASE');
  }
  assert.equal(resolveUrl('x', 'index.html'), 'http://localhost/x');
  assert.equal(resolveUrl('x', ''), 'http://localhost/x');
  assert.equal(resolveUrl('x', 'not a url'), 'http://localhost/x');
  assert.equal(resolveUrl('', 'not a url'), 'http://localhost/not%20a%20url');
  assert.equal(resolveUrl('x', 'https://example.com/a/'), 'https://example.com/a/x', 'happy path resolution unchanged');
});
