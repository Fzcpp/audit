import test from 'node:test';
import assert from 'node:assert/strict';

import {
  defaultBaseHref,
  parseUrl,
  resolveUrl,
} from '../../src/air-webhost/url.mjs';
import { VURL } from '../../src/air-webhost/url.mjs';

const B = String.fromCharCode(92);
const ORIGIN = 'http://127.0.0.1:8765';
const GAME_BASE = ORIGIN + '/game/sheep-sheep/game.html';
const QUERY_BASE = GAME_BASE + '?level=3#start';

function resolve(ref, base = GAME_BASE) {
  return resolveUrl(ref, base);
}

test('relative references resolve sibling and parent assets against the AIR game base', () => {
  assert.equal(resolve('./assets/a.png'), ORIGIN + '/game/sheep-sheep/assets/a.png');
  assert.equal(resolve('assets/a.png'), ORIGIN + '/game/sheep-sheep/assets/a.png');
  assert.equal(resolve('../shared/b.woff2'), ORIGIN + '/game/shared/b.woff2');
  assert.equal(resolve('../../other/c.css'), ORIGIN + '/other/c.css');
  assert.equal(resolve('../../../clamped.js'), ORIGIN + '/clamped.js');
  assert.equal(resolve('./assets/a.png?v=2#icon'), ORIGIN + '/game/sheep-sheep/assets/a.png?v=2#icon');
  assert.equal(resolve('assets/a.png', ORIGIN + '/game/sheep-sheep/'), ORIGIN + '/game/sheep-sheep/assets/a.png');
  assert.equal(resolve('assets/a.png', ORIGIN + '/game/sheep-sheep'), ORIGIN + '/game/assets/a.png');

  const parsed = parseUrl(resolve('./assets/a.png'));
  assert.equal(parsed.protocol, 'http:');
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.equal(parsed.port, '8765');
  assert.equal(parsed.host, '127.0.0.1:8765');
  assert.equal(parsed.origin, ORIGIN);
  assert.equal(parsed.pathname, '/game/sheep-sheep/assets/a.png');
  assert.equal(parsed.search, '');
  assert.equal(parsed.hash, '');
});

test('root-relative references keep origin host and port', () => {
  assert.equal(resolve('/game/x/y.png'), ORIGIN + '/game/x/y.png');
  assert.equal(resolve('/assets/../shared/f.woff2'), ORIGIN + '/shared/f.woff2');
  assert.equal(resolve('/?v=2#h'), ORIGIN + '/?v=2#h');
  const parsed = parseUrl(resolve('/game/x/y.png'));
  assert.equal(parsed.host, '127.0.0.1:8765');
  assert.equal(parsed.port, '8765');
  assert.equal(parsed.origin, ORIGIN);
});

test('query-only and fragment-only references follow WHATWG base semantics', () => {
  assert.equal(resolve('?v=2', QUERY_BASE), GAME_BASE + '?v=2');
  assert.equal(resolve('?v=2#icon', QUERY_BASE), GAME_BASE + '?v=2#icon');
  assert.equal(resolve('#icon', QUERY_BASE), GAME_BASE + '?level=3#icon');
  assert.equal(resolve('#', QUERY_BASE), GAME_BASE + '?level=3#');
  assert.equal(resolve('#icon'), GAME_BASE + '#icon');
  assert.equal(resolve('#a b', QUERY_BASE), GAME_BASE + '?level=3#a%20b');
  assert.equal(resolve('#a\'b', QUERY_BASE), GAME_BASE + '?level=3#a\'b');
  assert.equal(resolve('', QUERY_BASE), GAME_BASE + '?level=3');
  assert.equal(resolve('?', QUERY_BASE), GAME_BASE + '?');
  assert.equal(resolve('', GAME_BASE + '#old'), GAME_BASE);
});

test('absolute data: and blob: URLs pass through unchanged', () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const svg = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"></svg>';
  const text = 'data:text/plain,hello world';
  const quotes = 'data:a"b<c>d`e';
  const blob = 'blob:http://127.0.0.1:8765/11111111-2222-3333-4444-555555555555';
  for (const raw of [png, svg, text, quotes, blob, 'blob:null/abc']) {
    assert.equal(resolve(raw), raw);
    assert.equal(resolve(raw, QUERY_BASE), raw);
    assert.equal(parseUrl(raw).href, raw);
  }
});

test('protocol-relative references inherit the http scheme and normalize mixed backslashes', () => {
  assert.equal(resolve('//cdn.x/a.js'), 'http://cdn.x/a.js');
  assert.equal(resolve('//cdn.x/a.js', 'https://example.com/a/b'), 'https://cdn.x/a.js');
  assert.equal(resolve('//cdn.x:8080/a.js?v=1#h'), 'http://cdn.x:8080/a.js?v=1#h');
  assert.equal(resolve('//cdn.x/a.js', 'http://u:p@127.0.0.1:8765/game/x.html'), 'http://cdn.x/a.js');
  assert.equal(resolve(B + B + 'cdn.x/a.js'), 'http://cdn.x/a.js');
  assert.equal(resolve('/' + B + 'cdn.x/a.js'), 'http://cdn.x/a.js');
});

test('whitespace around references is trimmed and embedded tab/newline/CR stripped', () => {
  assert.equal(resolve('  ./assets/a.png  '), ORIGIN + '/game/sheep-sheep/assets/a.png');
  assert.equal(resolve('\t../shared/b.woff2\n'), ORIGIN + '/game/shared/b.woff2');
  assert.equal(resolve('\u0000./assets/a.png\u001f'), ORIGIN + '/game/sheep-sheep/assets/a.png');
  assert.equal(resolve('./as\nsets/a\r\t.png'), ORIGIN + '/game/sheep-sheep/assets/a.png');
  assert.equal(resolve('?v=2 '), GAME_BASE + '?v=2');
  assert.equal(resolve('   '), GAME_BASE);
  assert.equal(resolve('./a.png', '  ' + GAME_BASE + '  '), ORIGIN + '/game/sheep-sheep/a.png');
});

test('backslashes in special-scheme http references normalize to path separators', () => {
  assert.equal(resolve('assets' + B + 'a.png'), ORIGIN + '/game/sheep-sheep/assets/a.png');
  assert.equal(resolve('..' + B + 'shared' + B + 'b.woff2'), ORIGIN + '/game/shared/b.woff2');
  assert.equal(resolve('.' + B + 'assets' + B + '.' + B + 'a.png'), ORIGIN + '/game/sheep-sheep/assets/a.png');
  assert.equal(
    resolve('a' + B + 'b?q=a' + B + 'b#h' + B + 'c'),
    ORIGIN + '/game/sheep-sheep/a/b?q=a' + B + 'b#h' + B + 'c'
  );
  assert.equal(resolve(B + 'evil.com/x'), ORIGIN + '/evil.com/x');
});

test('same-scheme special references resolve against the base instead of a fresh host', () => {
  assert.equal(resolve('http:foo'), ORIGIN + '/game/sheep-sheep/foo');
  assert.equal(resolve('http:/foo'), ORIGIN + '/foo');
  assert.equal(resolve('http:' + B + 'foo'), ORIGIN + '/foo');
  assert.equal(resolve('http:../x'), ORIGIN + '/game/x');
  assert.equal(resolve('http://other/x'), 'http://other/x');
  assert.equal(resolve('HTTP:foo'), ORIGIN + '/game/sheep-sheep/foo');
  assert.equal(resolve('http:', QUERY_BASE), GAME_BASE + '?level=3');
  assert.equal(resolve('http:?q=1#h', QUERY_BASE), GAME_BASE + '?q=1#h');
  assert.equal(resolve('http:#h', QUERY_BASE), GAME_BASE + '?level=3#h');
  assert.equal(resolve('https:foo'), 'https://foo/');
  assert.equal(resolve('foo:bar', 'foo://host/a/b'), 'foo:bar');
  assert.equal(new VURL('http:foo', GAME_BASE).href, ORIGIN + '/game/sheep-sheep/foo');
});

test('double-slash path segments and dot segments normalize per WHATWG', () => {
  const base = 'http://example.com/a//b/c.html';
  assert.equal(resolve('..', base), 'http://example.com/a//');
  assert.equal(resolve('../..', base), 'http://example.com/a/');
  assert.equal(resolve('../x', base), 'http://example.com/a//x');
  assert.equal(resolve('.', base), 'http://example.com/a//b/');
  assert.equal(resolve('a//b'), ORIGIN + '/game/sheep-sheep/a//b');
  assert.equal(resolve('/a//../b'), ORIGIN + '/a/b');
  assert.equal(parseUrl('http://example.com/a//.').pathname, '/a//');
  assert.equal(parseUrl('http://example.com/a//..').pathname, '/a/');
  assert.equal(parseUrl('http://example.com/a//b/..').pathname, '/a//');
});

test('path and special-query encoding matches WHATWG percent-encode sets', () => {
  assert.equal(resolve('a^b.png'), ORIGIN + '/game/sheep-sheep/a%5Eb.png');
  assert.equal(parseUrl(ORIGIN + '/a^b').pathname, '/a%5Eb');
  assert.equal(resolve('?q=a\'b'), GAME_BASE + '?q=a%27b');
  assert.equal(resolve('?q=a\'b', 'foo://host/a/b'), 'foo://host/a/b?q=a\'b');
  assert.equal(parseUrl('foo://host/a?q=a\'b').search, '?q=a\'b');
  const u = new VURL('http://127.0.0.1:8765/a');
  u.search = '?q=a\'b';
  assert.equal(u.href, 'http://127.0.0.1:8765/a?q=a%27b');
});

test('relative bases resolve against defaultBaseHref while invalid bases fail closed and VURL shares semantics', () => {
  assert.equal(defaultBaseHref(), 'http' + '://' + 'localhost/');
  assert.equal(resolve('x.js', 'index.html'), 'http://localhost/x.js');
  assert.equal(resolve('x.js', 'sub/dir/page.html'), 'http://localhost/sub/dir/x.js');
  assert.equal(resolve('../x.js', 'sub/dir/page.html'), 'http://localhost/sub/x.js');
  for (const badBase of ['http://', 'http://exa mple.com/']) {
    assert.throws(
      () => resolve('x.js', badBase),
      (err) => err instanceof TypeError && err.code === 'ERR_INVALID_URL_BASE',
    );
  }
  assert.equal(new VURL('./assets/a.png', GAME_BASE).href, ORIGIN + '/game/sheep-sheep/assets/a.png');
  assert.equal(new VURL('?v=2', QUERY_BASE).href, GAME_BASE + '?v=2');
  assert.equal(new VURL('#icon', QUERY_BASE).href, GAME_BASE + '?level=3#icon');
  assert.equal(VURL.parse('/game/x/y.png', GAME_BASE).href, ORIGIN + '/game/x/y.png');
  assert.equal(VURL.parse('http://'), null);
  assert.throws(() => new VURL('//', GAME_BASE), TypeError);
});
