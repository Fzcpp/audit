import test from 'node:test';
import assert from 'node:assert/strict';

import {
  defaultBaseHref,
  parseUrl,
  resolveUrl,
  VURLSearchParams,
} from '../../src/air-webhost/url.mjs';
import { createLocation } from '../../src/air-webhost/location.mjs';
import { createMemoryStorage } from '../../src/air-webhost/storage.mjs';

test('parseUrl extracts protocol/host/path/search/hash/origin and defaults root path', () => {
  const parsed = parseUrl('https://example.com:8443/app/index.html?x=1&y=2#section');
  assert.equal(parsed.href, 'https://example.com:8443/app/index.html?x=1&y=2#section');
  assert.equal(parsed.protocol, 'https:');
  assert.equal(parsed.host, 'example.com:8443');
  assert.equal(parsed.hostname, 'example.com');
  assert.equal(parsed.port, '8443');
  assert.equal(parsed.pathname, '/app/index.html');
  assert.equal(parsed.search, '?x=1&y=2');
  assert.equal(parsed.hash, '#section');
  assert.equal(parsed.origin, 'https://example.com:8443');

  const bare = parseUrl('https://example.com');
  assert.equal(bare.href, 'https://example.com/');
  assert.equal(bare.pathname, '/');
  assert.equal(bare.origin, 'https://example.com');

  const about = parseUrl('about:blank');
  assert.equal(about.href, 'about:blank');
  assert.equal(about.protocol, 'about:');
  assert.equal(about.origin, 'null');

  assert.equal(parseUrl('/relative/path.js'), null);
  assert.equal(parseUrl('not a url'), null);
});

test('resolveUrl resolves relative paths, dot segments, root, query, hash and protocol-relative refs', () => {
  const base = 'https://example.com/app/sub/page.html?old=1#frag';
  assert.equal(resolveUrl('other.js', base), 'https://example.com/app/sub/other.js');
  assert.equal(resolveUrl('../up.js', base), 'https://example.com/app/up.js');
  assert.equal(resolveUrl('./same.js', base), 'https://example.com/app/sub/same.js');
  assert.equal(resolveUrl('/root.js', base), 'https://example.com/root.js');
  assert.equal(resolveUrl('?fresh=2', base), 'https://example.com/app/sub/page.html?fresh=2');
  assert.equal(resolveUrl('#next', base), 'https://example.com/app/sub/page.html?old=1#next');
  assert.equal(resolveUrl('//cdn.example.com/lib.js', base), 'https://cdn.example.com/lib.js');
  assert.equal(resolveUrl('https://other.test/x', base), 'https://other.test/x');
  assert.equal(resolveUrl('', base), 'https://example.com/app/sub/page.html?old=1');
  assert.equal(resolveUrl('dir/', base), 'https://example.com/app/sub/dir/');
  assert.equal(resolveUrl('a/b/../c.js', base), 'https://example.com/app/sub/a/c.js');
});

test('resolveUrl handles relative base normalization and default base', () => {
  assert.equal(defaultBaseHref(), 'http' + '://' + 'localhost/');
  assert.equal(resolveUrl('x.js', 'index.html'), 'http' + '://' + 'localhost/x.js');
  assert.equal(resolveUrl('../x.js', 'http://localhost/a/b/c.html'), 'http://localhost/a/x.js');
  assert.equal(resolveUrl('../../../../x.js', 'http://localhost/a/b/c.html'), 'http://localhost/x.js');
});

test('createLocation updates components through assign, replace and href setter', () => {
  const loc = createLocation('https://example.com/app/page.html?q=1#top');
  assert.equal(loc.protocol, 'https:');
  assert.equal(loc.host, 'example.com');
  assert.equal(loc.pathname, '/app/page.html');
  assert.equal(loc.search, '?q=1');
  assert.equal(loc.hash, '#top');
  assert.equal(loc.origin, 'https://example.com');
  assert.equal(loc.toString(), loc.href);
  assert.equal(String(loc), loc.href);

  loc.assign('../next.html?z=9');
  assert.equal(loc.href, 'https://example.com/next.html?z=9');
  assert.equal(loc.pathname, '/next.html');
  assert.equal(loc.search, '?z=9');
  assert.equal(loc.hash, '');

  loc.replace('#hash-only');
  assert.equal(loc.href, 'https://example.com/next.html?z=9#hash-only');
  assert.equal(loc.hash, '#hash-only');

  loc.href = 'sub/rel.js';
  assert.equal(loc.href, 'https://example.com/sub/rel.js');
});

test('createMemoryStorage supports Map semantics with string coercion and key order', () => {
  const storage = createMemoryStorage({ alpha: '1', beta: 2 });
  assert.equal(storage.length, 2);
  assert.equal(storage.getItem('alpha'), '1');
  assert.equal(storage.getItem('beta'), '2');
  assert.equal(storage.getItem('missing'), null);
  assert.equal(storage.key(0), 'alpha');
  assert.equal(storage.key(1), 'beta');
  assert.equal(storage.key(2), null);
  assert.equal(storage.key(-1), null);
  storage.setItem('gamma', 3);
  assert.equal(storage.getItem('gamma'), '3');
  assert.equal(storage.length, 3);
  storage.removeItem('alpha');
  assert.equal(storage.getItem('alpha'), null);
  assert.equal(storage.key(0), 'beta');
  storage.clear();
  assert.equal(storage.length, 0);
  assert.equal(storage.key(0), null);
});

test('resolveUrl percent-encodes spaces/non-ASCII and treats backslashes as path separators', () => {
  const base = 'https://example.com/app/index.html?old=1#frag';
  assert.equal(resolveUrl('my file.js', base), 'https://example.com/app/my%20file.js');
  assert.equal(resolveUrl('dir\\sub\\a b.js', base), 'https://example.com/app/dir/sub/a%20b.js');
  assert.equal(resolveUrl('?q=a b&cn=%E4%B8%AD', base), 'https://example.com/app/index.html?q=a%20b&cn=%E4%B8%AD');
  assert.equal(resolveUrl('#next section', base), 'https://example.com/app/index.html?old=1#next%20section');
  assert.equal(resolveUrl('caf\u00e9.js', base), 'https://example.com/app/caf%C3%A9.js');
  assert.equal(parseUrl('https://example.com/path with space').href, 'https://example.com/path%20with%20space');
});

test('resolveUrl normalizes percent-encoded %2e dot segments', () => {
  const base = 'https://example.com/app/sub/page.html';
  assert.equal(resolveUrl('%2e%2e/up.js', base), 'https://example.com/app/up.js');
  assert.equal(resolveUrl('%2e%2e/%2E%2E/top.js', base), 'https://example.com/top.js');
  assert.equal(resolveUrl('.%2e/mixed.js', base), 'https://example.com/app/mixed.js');
  assert.equal(resolveUrl('%2e/here.js', base), 'https://example.com/app/sub/here.js');
  assert.equal(resolveUrl('a/%2e%2e/b.js', base), 'https://example.com/app/sub/b.js');
});

test('parseUrl strips default ports for http/https/ws/wss and keeps non-default ports', () => {
  const http80 = parseUrl('http://example.com:80/x');
  assert.equal(http80.host, 'example.com');
  assert.equal(http80.port, '');
  assert.equal(http80.href, 'http://example.com/x');
  assert.equal(http80.origin, 'http://example.com');

  const https443 = parseUrl('https://example.com:443/x');
  assert.equal(https443.host, 'example.com');
  assert.equal(https443.port, '');
  assert.equal(https443.href, 'https://example.com/x');
  assert.equal(https443.origin, 'https://example.com');

  const https80 = parseUrl('https://example.com:80/x');
  assert.equal(https80.host, 'example.com:80');
  assert.equal(https80.port, '80');
  assert.equal(https80.origin, 'https://example.com:80');

  const http8443 = parseUrl('http://EXAMPLE.com:8443/x');
  assert.equal(http8443.host, 'example.com:8443');
  assert.equal(http8443.port, '8443');
  assert.equal(http8443.origin, 'http://example.com:8443');

  const ws = parseUrl('ws://example.com:80/socket');
  assert.equal(ws.host, 'example.com');
  assert.equal(ws.port, '');
  const wss = parseUrl('wss://example.com:443/socket');
  assert.equal(wss.host, 'example.com');
  assert.equal(wss.port, '');
});

test('VURLSearchParams parses, mutates, iterates and serializes form data', () => {
  const params = new VURLSearchParams('?mode=coop&name=%E4%B8%AD%E6%96%87&tag=a+b&empty=&flag');
  assert.equal(params.size, 5);
  assert.equal(params.has('mode'), true);
  assert.equal(params.has('missing'), false);
  assert.equal(params.get('mode'), 'coop');
  assert.equal(params.get('name'), '中文');
  assert.equal(params.get('tag'), 'a b');
  assert.equal(params.get('empty'), '');
  assert.equal(params.get('flag'), '');
  assert.equal(params.get('missing'), null);

  params.append('mode', 'dm');
  assert.deepEqual(params.getAll('mode'), ['coop', 'dm']);
  params.set('mode', 'single');
  assert.deepEqual(params.getAll('mode'), ['single']);
  params.delete('flag');
  assert.equal(params.has('flag'), false);

  const seen = [];
  params.forEach((value, key) => seen.push([key, value]));
  assert.deepEqual(seen, [
    ['mode', 'single'],
    ['name', '中文'],
    ['tag', 'a b'],
    ['empty', ''],
  ]);
  assert.deepEqual([...params.keys()], ['mode', 'name', 'tag', 'empty']);
  assert.deepEqual([...params.values()], ['single', '中文', 'a b', '']);
  assert.deepEqual([...params.entries()], seen);
  assert.equal(params.toString(), 'mode=single&name=%E4%B8%AD%E6%96%87&tag=a+b&empty=');

  const built = new VURLSearchParams([['x', '1'], ['q', 'a b+c&d=e']]);
  assert.equal(built.toString(), 'x=1&q=a+b%2Bc%26d%3De');
  built.sort();
  assert.equal(built.toString(), 'q=a+b%2Bc%26d%3De&x=1');
  const fromRecord = new VURLSearchParams({ a: 1, b: 'two words' });
  assert.equal(fromRecord.get('a'), '1');
  assert.equal(fromRecord.get('b'), 'two words');
  assert.equal(fromRecord.toString(), 'a=1&b=two+words');
  const copy = new VURLSearchParams(params);
  assert.equal(copy.toString(), params.toString());
  assert.equal(new VURLSearchParams().size, 0);
});
