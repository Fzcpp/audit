/**
 * M788 URL hot-path allocation regressions.
 *
 * Pins the behavior of the regex-free / array-free URL resolution paths in
 * src/air-webhost/url.mjs with concrete input -> output expectations:
 * - preprocessUrlText: trimming C0/space ends and stripping tab/LF/CR
 *   anywhere, while clean input passes through unchanged;
 * - schemePrefixEnd: scheme detection without the anchored RegExp match;
 * - normalizePath / isDoubleDotSegment / isPercent2eAt: in-place segment
 *   scanning with the same WHATWG results for '.' / '..' / '%2e' forms;
 * - backslash handling and query/fragment scans without search();
 * - the bounded base-href parse cache: repeated resolutions against the same
 *   absolute base reuse it, more than the cache limit entries still resolve
 *   correctly, and non-string bases are coerced per call (no stale cache);
 * - utf8PercentEncode: direct UTF-8 byte to %XX encoding for 1-4 byte code
 *   points (ASCII, 2-byte, 3-byte, astral 4-byte) without the old array.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseUrl,
  resolveUrl,
  encodeUrlText,
  VURL,
  VURLSearchParams,
} from '../../src/air-webhost/url.mjs';

test('parseUrl preprocesses surrounding C0/space and embedded tab/LF/CR', () => {
  assert.equal(
    parseUrl('  \t\n https://Example.COM/a/./b/../c?x=1#h \r\n').href,
    'https://example.com/a/c?x=1#h',
  );
  assert.equal(parseUrl('\u0000https://example.com/a\tb\nc\rd').href, 'https://example.com/abcd');
  assert.equal(parseUrl('https://example.com/plain').href, 'https://example.com/plain');
  assert.equal(parseUrl('   '), null);
  assert.equal(parseUrl(''), null);
});

test('parseUrl recognises scheme boundaries without an anchored RegExp', () => {
  assert.equal(parseUrl('HTTP://example.com').href, 'http://example.com/');
  assert.equal(parseUrl('hTtPs://example.com/x').href, 'https://example.com/x');
  assert.equal(parseUrl('foo+bar-1.2:opaque/./path').href, 'foo+bar-1.2:opaque/./path');
  assert.equal(parseUrl('foo+bar-1.2:opaque/./path').pathname, 'opaque/./path');
  assert.equal(parseUrl('mailto:a@b.com').href, 'mailto:a@b.com');
  assert.equal(parseUrl('1abc:def'), null);
  assert.equal(parseUrl(':x'), null);
  assert.equal(parseUrl('relative/path'), null);
});

test('parseUrl normalizes dot segments including %2e variants in place', () => {
  assert.equal(
    parseUrl('https://example.com/%2e/%2E/a/.%2e/b/%2e%2e/c/..').pathname,
    '/',
  );
  assert.equal(parseUrl('https://example.com/%2e').pathname, '/');
  assert.equal(parseUrl('https://example.com/%2E/').pathname, '/');
  assert.equal(parseUrl('https://example.com/.%2e').pathname, '/');
  assert.equal(parseUrl('https://example.com/%2e.').pathname, '/');
  assert.equal(parseUrl('https://example.com/%2e%2e').pathname, '/');
  assert.equal(parseUrl('https://example.com/a//../b').pathname, '/a/b');
  assert.equal(parseUrl('https://example.com/a//b').pathname, '/a//b');
  // Non-dot lookalikes are retained verbatim.
  assert.equal(parseUrl('https://example.com/..a/.../%2').pathname, '/..a/.../%2');
  assert.equal(parseUrl('https://example.com/..a/.../%2').href, 'https://example.com/..a/.../%2');
  // Trailing '..' leaves an empty final segment per WHATWG.
  assert.equal(parseUrl('https://example.com/a//b/..').pathname, '/a//');
});

test('parseUrl converts backslashes and keeps query/fragment verbatim', () => {
  assert.equal(
    parseUrl('https:\\\\example.com\\x\\y?q=a\\b#f\\g').href,
    'https://example.com/x/y?q=a\\b#f\\g',
  );
  assert.equal(parseUrl('https:\\\\example.com\\x\\y?q=a\\b#f\\g').pathname, '/x/y');
  assert.equal(parseUrl('file:///C:/a/../b').href, 'file:///C:/b');
  assert.equal(parseUrl('file://host/share/./x').href, 'file://host/share/x');
  assert.equal(parseUrl('https://example.com/a b/c d').href, 'https://example.com/a%20b/c%20d');
});

test('resolveUrl handles relative, root, query-only and fragment-only references', () => {
  assert.equal(resolveUrl('../x?q=1', 'https://example.com/a/b/c?y=2#f'), 'https://example.com/a/x?q=1');
  assert.equal(resolveUrl('', 'https://example.com/a/b/c?y=2#f'), 'https://example.com/a/b/c?y=2');
  assert.equal(resolveUrl('#frag', 'https://example.com/a/b/c?y=2#f'), 'https://example.com/a/b/c?y=2#frag');
  assert.equal(resolveUrl('?new', 'https://example.com/a/b/c?y=2#f'), 'https://example.com/a/b/c?new');
  assert.equal(resolveUrl('/abs/./p/../q', 'https://example.com/a/b/c'), 'https://example.com/abs/q');
  assert.equal(resolveUrl('a/./b/../c', 'https://example.com/a/b/c'), 'https://example.com/a/b/a/c');
  assert.equal(resolveUrl('x', 'https://example.com/a/b/'), 'https://example.com/a/b/x');
  // A single leading backslash stays a relative path segment; two open a
  // scheme-relative reference (mixed '/' + '\' counts as two).
  assert.equal(resolveUrl('\\rel', 'https://example.com/a/b/c'), 'https://example.com/rel');
  assert.equal(resolveUrl('\\\\rel', 'https://example.com/a/b/c'), 'https://rel/');
  assert.equal(
    resolveUrl('\\\\example.com\\x\\y?q=a\\b', 'https://example.com/a/b/c'),
    'https://example.com/x/y?q=a\\b',
  );
  assert.equal(resolveUrl('https:rel', 'https://example.com/a/b/c'), 'https://example.com/a/b/rel');
  assert.equal(resolveUrl('https://other.test/z', 'https://example.com/a/b/c'), 'https://other.test/z');
  // An invalid absolute base fails closed; relative bases resolve against the default base.
  assert.throws(
    () => resolveUrl('x', 'http://'),
    (err) => err instanceof TypeError && err.code === 'ERR_INVALID_URL_BASE',
  );
  assert.equal(resolveUrl('x', 'index.html'), 'http://localhost/x');
  assert.equal(resolveUrl('x', 'not a url'), 'http://localhost/x');
  assert.equal(resolveUrl('', 'not a url'), 'http://localhost/not%20a%20url');
});

test('resolveUrl base cache is bounded and still resolves after eviction', () => {
  for (let k = 0; k < 40; k += 1) {
    const base = 'https://h' + k + '.test/p/q/r';
    assert.equal(resolveUrl('../y', base), 'https://h' + k + '.test/p/y');
  }
  // Repeats against an already-seen absolute base stay exact.
  assert.equal(resolveUrl('g?z=1', 'https://example.com/a/b/c'), 'https://example.com/a/b/g?z=1');
  assert.equal(resolveUrl('g?z=1', 'https://example.com/a/b/c'), 'https://example.com/a/b/g?z=1');
  assert.equal(resolveUrl('g?z=1#h', 'https://example.com/a/b/c'), 'https://example.com/a/b/g?z=1#h');
});

test('resolveUrl does not cache non-string bases and coerces each time', () => {
  let calls = 0;
  const dynamicBase = {
    toString() {
      calls += 1;
      return calls === 1 ? 'https://one.test/a/b/' : 'https://two.test/c/d/';
    },
  };
  assert.equal(resolveUrl('x', dynamicBase), 'https://one.test/a/b/x');
  assert.equal(resolveUrl('x', dynamicBase), 'https://two.test/c/d/x');
  assert.equal(calls, 2);
});

test('encodeUrlText emits UTF-8 percent triplets without an intermediate array', () => {
  // 1-byte (ASCII), 2-byte (U+00E9), 3-byte (U+4E2D), 4-byte astral (U+1F600).
  assert.equal(encodeUrlText('a', 'path'), 'a');
  assert.equal(encodeUrlText('\u00e9', 'path'), '%C3%A9');
  assert.equal(encodeUrlText('\u4e2d', 'path'), '%E4%B8%AD');
  assert.equal(encodeUrlText('\uD83D\uDE00', 'path'), '%F0%9F%98%80');
  assert.equal(encodeUrlText('a b\u00e9\u4e2d', 'query'), 'a%20b%C3%A9%E4%B8%AD');
});

test('VURL and VURLSearchParams remain consistent after the hot-path changes', () => {
  const u = new VURL('/a/./b/../c?x=1#h', 'https://user:pass@example.com:8443/dir/page.html');
  assert.equal(u.href, 'https://user:pass@example.com:8443/a/c?x=1#h');
  assert.equal(u.pathname, '/a/c');
  assert.equal(u.host, 'example.com:8443');
  assert.equal(u.origin, 'https://example.com:8443');
  u.searchParams.set('y', '2');
  assert.equal(u.search, '?x=1&y=2');
  assert.equal(u.hash, '#h');
  const p = new VURLSearchParams('?a=1&b=2');
  assert.equal(p.get('b'), '2');
  p.append('c', '3');
  assert.equal(p.toString(), 'a=1&b=2&c=3');
});
