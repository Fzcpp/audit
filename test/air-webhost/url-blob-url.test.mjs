import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseUrl,
  resolveUrl,
  VURL,
  VURLSearchParams,
  createBlobUrlRegistry,
  createURLConstructor,
} from '../../src/air-webhost/url.mjs';

test('VURL getters expose href/protocol/host/hostname/port/pathname/search/hash/origin', () => {
  const { URL } = createURLConstructor();
  const u = new URL('https://user:pass@example.com:8443/app/index.html?x=1&y=2#section');
  assert.equal(u.href, 'https://user:pass@example.com:8443/app/index.html?x=1&y=2#section');
  assert.equal(u.protocol, 'https:');
  assert.equal(u.host, 'example.com:8443');
  assert.equal(u.hostname, 'example.com');
  assert.equal(u.port, '8443');
  assert.equal(u.username, 'user');
  assert.equal(u.password, 'pass');
  assert.equal(u.pathname, '/app/index.html');
  assert.equal(u.search, '?x=1&y=2');
  assert.equal(u.hash, '#section');
  assert.equal(u.origin, 'https://example.com:8443');
  assert.equal(u.toString(), u.href);
  assert.equal(u.toJSON(), u.href);
  assert.equal(String(u), u.href);
  assert.equal(Object.prototype.toString.call(u), '[object URL]');
  assert.ok(u instanceof URL);
  assert.ok(u instanceof VURL);
});

test('VURL constructors: object input, base forms, invalid inputs throw TypeError', () => {
  const { URL } = createURLConstructor();
  assert.equal(new URL({ toString: () => 'https://a.com/z' }).href, 'https://a.com/z');
  assert.equal(new URL(new URL('https://a.com/x')).href, 'https://a.com/x');
  assert.equal(new URL('y', new URL('https://a.com/d/p')).href, 'https://a.com/d/y');
  assert.equal(new URL('y.txt', 'file:///tmp/dir/').href, 'file:///tmp/dir/y.txt');
  assert.throws(() => new URL(), TypeError);
  assert.throws(() => new URL('https://example.com:99999/x'), TypeError);
  assert.throws(() => new URL('https://example.com:abc/x'), TypeError);
  assert.throws(() => new URL('http://'), TypeError);
  assert.throws(() => new URL('http://?q=1'), TypeError);
  assert.throws(() => new URL('x', 'about:blank'), TypeError);
  assert.throws(() => new URL('/only-relative'), TypeError);
  assert.equal(URL.canParse('http://x.com'), true);
  assert.equal(URL.canParse('::bad'), false);
  assert.equal(URL.canParse('rel', 'https://a.com/'), true);
  assert.equal(URL.parse('https://a.com:81/x')?.href, 'https://a.com:81/x');
  assert.ok(URL.parse('https://a.com:81/x') instanceof URL);
  assert.equal(URL.parse('::bad'), null);
});

test('VURL special-scheme slash handling matches native (incl. opaque bases)', () => {
  const { URL } = createURLConstructor();
  assert.equal(new URL('http:a.com/x').href, 'http://a.com/x');
  assert.equal(new URL('http:/a.com/x').href, 'http://a.com/x');
  assert.equal(new URL('http:///path').href, 'http://path/');
  assert.equal(new URL('http:////a.com/x').href, 'http://a.com/x');
  assert.equal(new URL('http://///a.com/x').href, 'http://a.com/x');
  assert.equal(new URL('file:///tmp/x.txt').href, 'file:///tmp/x.txt');
  assert.equal(new URL('file://host/share/x').href, 'file://host/share/x');
  assert.equal(new URL('file:/tmp/x.txt').href, 'file:///tmp/x.txt');
  assert.equal(new URL('file:tmp/x.txt').href, 'file:///tmp/x.txt');
  assert.equal(new URL('file:').href, 'file:///');
  assert.equal(new URL('file:////tmp/x').href, 'file:////tmp/x');
  assert.equal(new URL('about:blank').pathname, 'blank');
  assert.equal(new URL('about:blank').origin, 'null');
  assert.equal(new URL('data:text/plain,hi').pathname, 'text/plain,hi');
  assert.equal(new URL('#f', 'about:blank').href, 'about:blank#f');
});

test('VURL component setters: href/protocol/host/hostname/port/username/password/pathname/search/hash', () => {
  const { URL } = createURLConstructor();

  const u = new URL('https://a.com/p?x=1#f');
  u.hostname = 'b.com';
  assert.equal(u.href, 'https://b.com/p?x=1#f');
  u.port = '81';
  assert.equal(u.href, 'https://b.com:81/p?x=1#f');
  u.port = '';
  assert.equal(u.href, 'https://b.com/p?x=1#f');
  u.host = 'c.com:8443';
  assert.equal(u.host, 'c.com:8443');
  assert.equal(u.port, '8443');
  u.pathname = 'q/r';
  assert.equal(u.href, 'https://c.com:8443/q/r?x=1#f');
  u.search = '?y=2';
  assert.equal(u.search, '?y=2');
  u.hash = 'sec';
  assert.equal(u.href, 'https://c.com:8443/q/r?y=2#sec');
  u.username = 'a:b@c';
  assert.equal(u.username, 'a%3Ab%40c');
  assert.equal(u.href, 'https://a%3Ab%40c@c.com:8443/q/r?y=2#sec');
  u.password = 'p:ss';
  assert.equal(u.href, 'https://a%3Ab%40c:p%3Ass@c.com:8443/q/r?y=2#sec');
  u.protocol = 'http';
  assert.equal(u.href, 'http://a%3Ab%40c:p%3Ass@c.com:8443/q/r?y=2#sec');
});

test('VURL setters ignore invalid transitions like native (no crash, href preserved)', () => {
  const { URL } = createURLConstructor();
  const u = new URL('https://a.com:81/p');
  u.host = 'b.com:99999';
  assert.equal(u.href, 'https://b.com:81/p');
  assert.equal(u.port, '81');
  u.port = 'abc';
  assert.equal(u.href, 'https://b.com:81/p');
  u.port = '99999';
  assert.equal(u.href, 'https://b.com:81/p');
  u.protocol = 'about';
  assert.equal(u.href, 'https://b.com:81/p');
  u.hostname = 'u@b.com';
  assert.equal(u.href, 'https://b.com:81/p');
  u.host = '';
  assert.equal(u.href, 'https://b.com:81/p');

  const f = new URL('file:///tmp/x');
  f.port = '81';
  assert.equal(f.href, 'file:///tmp/x');
  f.username = 'u';
  assert.equal(f.href, 'file:///tmp/x');
  f.protocol = 'https';
  assert.equal(f.href, 'file:///tmp/x');

  const opaque = new URL('about:blank');
  opaque.pathname = '/x';
  opaque.username = 'x';
  opaque.host = 'x.com';
  assert.equal(opaque.href, 'about:blank');

  const fileHost = new URL('file://srv/share/x');
  fileHost.protocol = 'https';
  assert.equal(fileHost.href, 'https://srv/share/x');

  const nonHost = new URL('non://h/p');
  nonHost.protocol = 'xyz';
  assert.equal(nonHost.href, 'xyz://h/p');
  nonHost.protocol = 'file';
  assert.equal(nonHost.href, 'xyz://h/p');

  const nonSlash = new URL('non:/a/b');
  nonSlash.pathname = '/x';
  assert.equal(nonSlash.href, 'non:/x');
});

test('VURL href setter is absolute-only (relative/empty throws, value preserved)', () => {
  const { URL } = createURLConstructor();
  const u = new URL('https://a.com/p?q=1#f');
  assert.throws(() => { u.href = '/r'; }, TypeError);
  assert.equal(u.href, 'https://a.com/p?q=1#f');
  assert.throws(() => { u.href = ''; }, TypeError);
  assert.equal(u.href, 'https://a.com/p?q=1#f');
  assert.throws(() => { u.href = 'http://[bad'; }, TypeError);
  assert.equal(u.href, 'https://a.com/p?q=1#f');
  u.href = 'https://b.com:81/q?y=2';
  assert.equal(u.href, 'https://b.com:81/q?y=2');
  assert.equal(u.searchParams.get('y'), '2');
});

test('VURL bare ?/# search/hash setters keep the separator in href, getter reads empty', () => {
  const { URL } = createURLConstructor();
  const u = new URL('https://a.com/p');
  u.search = '?';
  assert.equal(u.href, 'https://a.com/p?');
  assert.equal(u.search, '');
  u.searchParams.append('a', '1');
  assert.equal(u.href, 'https://a.com/p?a=1');
  u.hash = '#';
  assert.equal(u.href, 'https://a.com/p?a=1#');
  assert.equal(u.hash, '');
  u.hash = '';
  assert.equal(u.href, 'https://a.com/p?a=1');
  u.search = '';
  assert.equal(u.href, 'https://a.com/p');
});

test('VURL searchParams is live: identity stable, mutations flow into href/search', () => {
  const { URL } = createURLConstructor();
  const u = new URL('https://a.com/p?x=1&x=2');
  const sp = u.searchParams;
  assert.equal(sp, u.searchParams);
  sp.append('y', '3');
  assert.equal(u.href, 'https://a.com/p?x=1&x=2&y=3');
  assert.equal(u.search, '?x=1&x=2&y=3');
  sp.set('x', '9');
  assert.equal(u.href, 'https://a.com/p?x=9&y=3');
  sp.delete('y');
  assert.equal(u.href, 'https://a.com/p?x=9');
  u.search = '?z=9';
  assert.equal(sp.get('z'), '9');
  assert.equal(sp.get('x'), null);
  assert.equal(sp, u.searchParams);
  u.searchParams.delete('z');
  assert.equal(u.href, 'https://a.com/p');
  assert.equal(u.searchParams.size, 0);
});

test('resolveUrl: relative resolution against bases with path/query (mission cases)', () => {
  assert.equal(resolveUrl('../img.png', 'https://a.com/games/x/index.html?y=1'), 'https://a.com/games/img.png');
  assert.equal(resolveUrl('img.png', 'https://a.com/games/x/index.html?y=1'), 'https://a.com/games/x/img.png');
  assert.equal(resolveUrl('?game=boxhead&mode=coop', 'https://a.com/play?p=0'), 'https://a.com/play?game=boxhead&mode=coop');
  assert.equal(resolveUrl('#frag', 'https://a.com/p?q=1'), 'https://a.com/p?q=1#frag');
  assert.equal(resolveUrl('', 'https://a.com/p?q=1#old'), 'https://a.com/p?q=1');
  assert.equal(resolveUrl('//cdn.example.com/lib.js', 'https://a.com/'), 'https://cdn.example.com/lib.js');
  assert.equal(resolveUrl('a//b', 'https://example.com/dir/page'), 'https://example.com/dir/a//b');
  assert.equal(resolveUrl('/a//../b', 'https://example.com/'), 'https://example.com/a/b');
  assert.equal(resolveUrl('x', 'about:blank'), null);
  assert.equal(resolveUrl('http://a.com:99999/', 'https://b.com/'), null);
  assert.equal(resolveUrl('#f', 'about:blank'), 'about:blank#f');
});

test('parseUrl returns null for invalid absolute URLs (ports, empty special hosts)', () => {
  assert.equal(parseUrl('https://a.com:99999/'), null);
  assert.equal(parseUrl('https://a.com:abc/'), null);
  assert.equal(parseUrl('http://'), null);
  assert.equal(parseUrl('http://?q=1'), null);
  assert.equal(parseUrl('http:///'), null);
  assert.equal(parseUrl('/relative/path.js'), null);
  assert.equal(parseUrl('https://a.com:65535/')?.port, '65535');
  const authed = parseUrl('https://user:pass@example.com:8443/p');
  assert.equal(authed.username, 'user');
  assert.equal(authed.password, 'pass');
  assert.equal(authed.href, 'https://user:pass@example.com:8443/p');
});

test('VURLSearchParams: append keeps duplicates, set replaces first position (native semantics)', () => {
  const p = new VURLSearchParams('?mode=coop&mode=dm&tag=a');
  assert.deepEqual(p.getAll('mode'), ['coop', 'dm']);
  p.append('mode', 'single');
  assert.deepEqual(p.getAll('mode'), ['coop', 'dm', 'single']);
  p.set('mode', 'arena');
  assert.deepEqual(p.getAll('mode'), ['arena']);
  assert.deepEqual([...p.keys()], ['mode', 'tag']);
  p.set('new', 'v');
  assert.equal(p.get('new'), 'v');
  p.delete('tag');
  assert.equal(p.has('tag'), false);
  assert.equal(p.size, 2);
});

test('VURLSearchParams: space/+ encoding round-trip and percent-decoding edges', () => {
  const p = new VURLSearchParams('a=hello+world&b=hello%20world&c=%2B&d=%zz&e=%');
  assert.equal(p.get('a'), 'hello world');
  assert.equal(p.get('b'), 'hello world');
  assert.equal(p.get('c'), '+');
  assert.equal(p.get('d'), '%zz');
  assert.equal(p.get('e'), '%');
  const built = new VURLSearchParams([['q', 'a b+c&d=e'], ['sp ace', 'x y']]);
  assert.equal(built.toString(), 'q=a+b%2Bc%26d%3De&sp+ace=x+y');
  const roundTrip = new VURLSearchParams(built.toString());
  assert.equal(roundTrip.get('q'), 'a b+c&d=e');
  assert.equal(roundTrip.get('sp ace'), 'x y');
  assert.equal(new VURLSearchParams([['a', '~!*()']]).toString(), 'a=%7E%21*%28%29');
});

test('VURLSearchParams: get/getAll/has/delete with optional value, sort stability', () => {
  const p = new VURLSearchParams('a=1&a=2&b=1');
  assert.equal(p.get('a'), '1');
  assert.equal(p.get('missing'), null);
  assert.deepEqual(p.getAll('a'), ['1', '2']);
  assert.deepEqual(p.getAll('missing'), []);
  assert.equal(p.has('a'), true);
  assert.equal(p.has('a', '2'), true);
  assert.equal(p.has('a', '3'), false);
  assert.equal(p.has('a', undefined), true);
  p.delete('a', '1');
  assert.deepEqual(p.getAll('a'), ['2']);
  p.delete('a', 'nope');
  assert.deepEqual(p.getAll('a'), ['2']);
  p.delete('missing');
  p.append('c', '3');
  p.append('a', '0');
  p.sort();
  // Stable by name only: 'a' values keep append order (2 before 0).
  assert.equal(p.toString(), 'a=2&a=0&b=1&c=3');
});

test('VURLSearchParams: iterable/Map init, argument validation, fresh entry arrays', () => {
  assert.equal(new VURLSearchParams(new Map([['k', 'v']])).toString(), 'k=v');
  function* gen() { yield ['x', '1']; yield ['y', '2']; }
  assert.equal(new VURLSearchParams(gen()).toString(), 'x=1&y=2');
  assert.throws(() => new VURLSearchParams([['a']]), TypeError);
  assert.throws(() => new VURLSearchParams().append('a'), TypeError);
  assert.throws(() => new VURLSearchParams().append(), TypeError);
  assert.throws(() => new VURLSearchParams().get(), TypeError);
  assert.throws(() => new VURLSearchParams().set('a'), TypeError);
  const p = new VURLSearchParams('a=1');
  const entry = p.entries().next().value;
  entry[0] = 'mutated';
  assert.equal(p.get('a'), '1');
  assert.equal(Object.prototype.toString.call(p), '[object URLSearchParams]');
});

test('VURL host/hostname setters keep the port, accept IPv6, and mirror native port-text rules', () => {
  const { URL } = createURLConstructor();

  const u = new URL('https://a.com:81/p');
  u.host = 'b.com';
  assert.equal(u.href, 'https://b.com:81/p');
  u.host = 'b.com:';
  assert.equal(u.href, 'https://b.com:81/p');
  u.host = 'b.com:99999';
  assert.equal(u.href, 'https://b.com:81/p');
  u.host = 'b.com:abc';
  assert.equal(u.href, 'https://b.com:81/p');
  u.host = 'b.com:99x';
  assert.equal(u.href, 'https://b.com:99/p');
  u.host = '[::1]';
  assert.equal(u.href, 'https://[::1]:99/p');
  assert.equal(u.hostname, '[::1]');
  // Userinfo-shaped host assignments keep only the head hostname/port.
  u.host = 'u:p@b.com:99';
  assert.equal(u.href, 'https://u:99/p');
  assert.equal(u.username, '');
  u.host = 'x@y.com';
  assert.equal(u.href, 'https://u:99/p');

  const hn = new URL('https://a.com:81/p');
  hn.hostname = 'b.com:99';
  assert.equal(hn.href, 'https://a.com:81/p');
  hn.hostname = 'b.com:';
  assert.equal(hn.href, 'https://a.com:81/p');
  hn.hostname = 'b.com:abc';
  assert.equal(hn.href, 'https://a.com:81/p');
  hn.hostname = '[::1]:99';
  assert.equal(hn.href, 'https://a.com:81/p');
  hn.hostname = '[::1]';
  assert.equal(hn.href, 'https://[::1]:81/p');
  hn.hostname = 'c.com';
  assert.equal(hn.href, 'https://c.com:81/p');

  const nonHost = new URL('non://a.com:81/p');
  nonHost.host = 'b.com';
  assert.equal(nonHost.href, 'non://b.com:81/p');
  nonHost.host = 'b.com:';
  assert.equal(nonHost.href, 'non://b.com:81/p');

  const fileHost = new URL('file:///p');
  fileHost.host = 'b.com:81';
  assert.equal(fileHost.href, 'file:///p');
  fileHost.host = '[::1]';
  assert.equal(fileHost.href, 'file://[::1]/p');
});

test('VURL stray-% text survives verbatim in constructor, resolveUrl and setters', () => {
  const { URL } = createURLConstructor();
  assert.equal(new URL('https://a.com/p?q=%zz&x=%2#%zz').href, 'https://a.com/p?q=%zz&x=%2#%zz');
  assert.equal(new URL('https://%zz:%2@a.com/').href, 'https://%zz:%2@a.com/');
  assert.equal(new URL('non:a%b%zz').href, 'non:a%b%zz');
  assert.equal(resolveUrl('../img%zz.png', 'https://a.com/games/x/index.html?y=1'), 'https://a.com/games/img%zz.png');

  const u = new URL('https://a.com/p');
  u.pathname = '/x%zz%2%41';
  assert.equal(u.href, 'https://a.com/x%zz%2%41');
  u.search = '?q=%zz%2';
  assert.equal(u.href, 'https://a.com/x%zz%2%41?q=%zz%2');
  u.hash = '%zz%2';
  assert.equal(u.href, 'https://a.com/x%zz%2%41?q=%zz%2#%zz%2');
  u.username = '%zz';
  assert.equal(u.href, 'https://%zz@a.com/x%zz%2%41?q=%zz%2#%zz%2');
});

test('VURL constructor matches native base validation (empty/null/invalid, undefined text)', () => {
  const { URL } = createURLConstructor();
  assert.throws(() => new URL('https://a.com/x', ''), TypeError);
  assert.throws(() => new URL('https://a.com/x', null), TypeError);
  assert.throws(() => new URL('https://a.com/x', 'garbage'), TypeError);
  assert.throws(() => new URL('https://a.com/x', 123), TypeError);
  assert.equal(new URL('https://a.com/x', undefined).href, 'https://a.com/x');
  assert.throws(() => new URL(undefined), TypeError);
  assert.equal(new URL(undefined, 'https://a.com/').href, 'https://a.com/undefined');
  assert.equal(new URL(null, 'https://a.com/').href, 'https://a.com/null');
  assert.equal(URL.canParse('https://a.com/x', ''), false);
  assert.equal(URL.canParse('https://a.com/x', null), false);
  assert.equal(URL.parse('https://a.com/x', ''), null);
  assert.throws(() => URL.parse(Symbol('s')), TypeError);
  assert.throws(() => URL.canParse(Symbol('s')), TypeError);
});

test('resolveUrl backslash scheme-relative rules match native for special and non-special bases', () => {
  const B = String.fromCharCode(92);
  assert.equal(resolveUrl(B + B + 'evil.com/x', 'https://a.com/dir/page'), 'https://evil.com/x');
  assert.equal(resolveUrl(B + 'evil.com/x', 'https://a.com/dir/page'), 'https://a.com/evil.com/x');
  assert.equal(resolveUrl('/' + B + 'evil.com/x', 'https://a.com/dir/page'), 'https://evil.com/x');
  assert.equal(resolveUrl(B + '/evil.com/x', 'https://a.com/dir/page'), 'https://evil.com/x');
  assert.equal(resolveUrl(B + B + 'evil.com/x', 'non://a.com/dir/page'), 'non://a.com/dir/' + B + B + 'evil.com/x');
  assert.equal(resolveUrl('//evil.com/x', 'non://a.com/dir/page'), 'non://evil.com/x');
  assert.equal(resolveUrl('#a' + B + 'b', 'https://a.com/d/page'), 'https://a.com/d/page#a' + B + 'b');
});

test('BoundURL.parse() returns bound-class instances; Symbol setters and revoke throw TypeError', () => {
  const { URL } = createURLConstructor();
  const parsed = URL.parse('https://a.com:81/x');
  assert.ok(parsed instanceof URL);
  assert.ok(parsed instanceof VURL);
  assert.equal(VURL.parse('https://a.com:81/x') instanceof VURL, true);
  assert.equal(VURL.parse('https://a.com:81/x') instanceof URL, false);

  const u = new URL('https://a.com:81/p');
  assert.throws(() => { u.host = Symbol('s'); }, TypeError);
  assert.throws(() => { u.hostname = Symbol('s'); }, TypeError);
  assert.throws(() => { u.port = Symbol('s'); }, TypeError);
  assert.throws(() => { u.pathname = Symbol('s'); }, TypeError);
  assert.throws(() => { u.search = Symbol('s'); }, TypeError);
  assert.throws(() => { u.hash = Symbol('s'); }, TypeError);
  assert.throws(() => { u.username = Symbol('s'); }, TypeError);
  assert.throws(() => { u.href = Symbol('s'); }, TypeError);
  assert.equal(u.href, 'https://a.com:81/p');
  assert.throws(() => URL.revokeObjectURL(Symbol('s')), TypeError);
});

test('createObjectURL mints unique blob:nodedata: URLs resolvable through the registry', async () => {
  const { URL, blobRegistry } = createURLConstructor();
  assert.equal(typeof URL.createObjectURL, 'function');
  assert.equal(typeof URL.revokeObjectURL, 'function');
  const blob = new Blob(['hello'], { type: 'text/plain' });
  const u1 = URL.createObjectURL(blob);
  const u2 = URL.createObjectURL(blob);
  assert.ok(u1.startsWith('blob:nodedata:'));
  assert.ok(u2.startsWith('blob:nodedata:'));
  assert.notEqual(u1, u2);
  assert.equal(blobRegistry.resolveBlobUrl(u1), blob);
  assert.equal(blobRegistry.hasBlobUrl(u1), true);
  assert.equal(await blobRegistry.resolveBlobUrl(u1).text(), 'hello');

  // The minted URL parses through the virtual URL class.
  const parsed = new URL(u1);
  assert.equal(parsed.protocol, 'blob:');
  assert.equal(parsed.pathname, u1.slice('blob:'.length));
  assert.equal(parsed.origin, 'null');
});

test('createObjectURL accepts Blob-like (cross-realm duck-typed) values and rejects junk', async () => {
  const { URL, blobRegistry } = createURLConstructor();
  const fake = {
    size: 5,
    type: 'application/octet-stream',
    arrayBuffer: async () => new Uint8Array([104, 101, 108, 108, 111]).buffer,
    text: async () => 'hello',
  };
  const url = URL.createObjectURL(fake);
  assert.equal(blobRegistry.resolveBlobUrl(url), fake);
  assert.equal(await blobRegistry.resolveBlobUrl(url).text(), 'hello');
  assert.throws(() => URL.createObjectURL('nope'), TypeError);
  assert.throws(() => URL.createObjectURL(null), TypeError);
  assert.throws(() => URL.createObjectURL({ size: 1, type: '' }), TypeError);
  assert.throws(() => URL.createObjectURL({ size: 1, type: '', arrayBuffer: 'no' }), TypeError);
});

test('revokeObjectURL invalidates cleanly; unknown revokes never crash', () => {
  const { URL, blobRegistry } = createURLConstructor();
  const blob = new Blob(['x']);
  const url = URL.createObjectURL(blob);
  assert.equal(blobRegistry.hasBlobUrl(url), true);
  URL.revokeObjectURL(url);
  assert.equal(blobRegistry.resolveBlobUrl(url), null);
  assert.equal(blobRegistry.hasBlobUrl(url), false);
  // Double revoke + unknown/non-blob URLs are silent no-ops (native parity).
  URL.revokeObjectURL(url);
  URL.revokeObjectURL('blob:whatever');
  URL.revokeObjectURL('https://example.com/not-a-blob');
  URL.revokeObjectURL('');
  URL.revokeObjectURL(null);
  // The URL text itself still parses; only the registry entry is gone.
  assert.equal(new URL(url).href, url);
});

test('blob registry forwards to injected platform hooks (fetch-reachable store)', async () => {
  const platformStore = new Map();
  const hooks = {
    registerBlobUrl(url, blob) { platformStore.set(url, blob); },
    revokeBlobUrl(url) { platformStore.delete(url); },
    resolveBlobUrl(url) { return platformStore.get(url) || null; },
  };
  const registry = createBlobUrlRegistry(hooks);
  const { URL } = createURLConstructor({ blobRegistry: registry });
  const blob = new Blob(['payload'], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  assert.equal(platformStore.get(url), blob);
  assert.equal(await platformStore.get(url).text(), 'payload');
  URL.revokeObjectURL(url);
  assert.equal(platformStore.has(url), false);

  // Platform-shaped injection ({ platform: { registerBlobUrl, ... } }).
  const platformRegistry = createBlobUrlRegistry({ platform: hooks });
  const u2 = platformRegistry.createObjectURL(blob);
  assert.equal(platformStore.get(u2), blob);
  platformRegistry.revokeObjectURL(u2);
  assert.equal(platformStore.has(u2), false);

  // Throwing hooks fail closed with typed errors and preserve store consistency.
  const registerBoom = new Error('register-boom');
  const revokeBoom = new Error('revoke-boom');
  const resolveBoom = new Error('resolve-boom');
  let externalStore = new Map();
  const strictRegistry = createBlobUrlRegistry({
    registerBlobUrl(u, b) { externalStore.set(u, b); },
    revokeBlobUrl(u) { externalStore.delete(u); },
    resolveBlobUrl(u) { return externalStore.get(u) || null; },
  });
  const u3 = strictRegistry.createObjectURL(blob);
  assert.equal(strictRegistry.resolveBlobUrl(u3), blob);
  assert.equal(externalStore.get(u3), blob);
  strictRegistry.revokeObjectURL(u3);
  assert.equal(strictRegistry.resolveBlobUrl(u3), null);

  const angry = createBlobUrlRegistry({
    registerBlobUrl() { throw registerBoom; },
    revokeBlobUrl() { throw revokeBoom; },
    resolveBlobUrl() { throw resolveBoom; },
  });
  assert.throws(
    () => angry.createObjectURL(blob),
    (err) => err instanceof TypeError && err.code === 'ERR_BLOB_REGISTER_HOOK_FAILED' && err.cause === registerBoom,
  );
  assert.equal(angry.store.size, 0);
  angry.store.set('blob:nodedata:kept', blob);
  assert.throws(
    () => angry.revokeObjectURL('blob:nodedata:kept'),
    (err) => err instanceof TypeError && err.code === 'ERR_BLOB_REVOKE_HOOK_FAILED' && err.cause === revokeBoom,
  );
  assert.equal(angry.store.get('blob:nodedata:kept'), blob);
  assert.throws(
    () => angry.resolveBlobUrl('blob:nodedata:missing'),
    (err) => err instanceof TypeError && err.code === 'ERR_BLOB_RESOLVE_HOOK_FAILED' && err.cause === resolveBoom,
  );
});

test('blob:nodedata: URLs from one constructor do not leak into another registry', () => {
  const a = createURLConstructor();
  const b = createURLConstructor();
  const blob = new Blob(['x']);
  const urlA = a.URL.createObjectURL(blob);
  assert.equal(a.blobRegistry.resolveBlobUrl(urlA), blob);
  assert.equal(b.blobRegistry.resolveBlobUrl(urlA), null);
  const urlB = b.URL.createObjectURL(blob);
  assert.notEqual(urlA, urlB);
});
