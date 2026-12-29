// M44 web-boot cold-start optimizations: loader no-double-copy, single-pass
// CSS/base collection. Pure Node, no browser. Behavior must match the legacy
// walk/dedup semantics exactly (order, indices, fail-closed caps, isolation).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  collectCssSources,
  createResourceLoader,
  resolveDocumentBaseUrl,
} from '../../src/air-web-boot/resources.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

test('M44 loader: capped single fetchBytes isolates caller bytes and enforces cap without double copy', async () => {
  const backing = new Uint8Array([65, 66, 67, 68]);
  let fetchCalls = 0;
  const loader = createResourceLoader({
    fetchBytes: async () => { fetchCalls += 1; return backing; },
  });
  const out = await loader.fetchBytes('https://x.test/big.bin', { maxBytes: 100 });
  assert.deepEqual(Array.from(out), [65, 66, 67, 68]);
  assert.notEqual(out, backing, 'caller receives its own copy, never the fetcher buffer');
  assert.notEqual(out.buffer, backing.buffer);
  out[0] = 90;
  assert.equal(backing[0], 65, 'mutating the returned copy never touches fetcher bytes');

  const pair = await Promise.all([
    loader.fetchBytes('https://x.test/pair.bin', { maxBytes: 100 }),
    loader.fetchBytes('https://x.test/pair.bin', { maxBytes: 100 }),
  ]);
  assert.notEqual(pair[0], pair[1], 'concurrent deduped callers get independent buffers');
  assert.notEqual(pair[0].buffer, pair[1].buffer);
  pair[0][1] = 91;
  assert.equal(pair[1][1], 66);
  assert.equal(fetchCalls, 2, 'one underlying fetch per distinct URL');

  await assert.rejects(
    loader.fetchBytes('https://x.test/over.bin', { maxBytes: 2 }),
    (err) => err && err.code === 'RESOURCE_TOO_LARGE' && err.maxBytes === 2,
  );
});

test('M44 loader: string payload cap uses UTF-8 length without encoding allocation', async () => {
  const loader = createResourceLoader({ fetchText: async () => 'héllo→world' });
  const ok = await loader.fetchBytes('https://x.test/s', { maxBytes: 64 });
  assert.equal(typeof ok, 'string', 'fetchText-sourced script data stays a string');
  assert.equal(ok, 'héllo→world');
  await assert.rejects(
    loader.fetchBytes('https://x.test/s2', { maxBytes: 10 }),
    (err) => err && err.code === 'RESOURCE_TOO_LARGE',
  );
});

test('M44 collectCssSources: document order, indices and base resolution match legacy walk', () => {
  const doc = buildDocumentFromHtml(
    '<!doctype html><html><head><base href="https://cdn.test/sub/">'
    + '<style>.a{}</style><link rel="stylesheet" href="a.css">'
    + '<link rel="stylesheet" disabled href="no.css">'
    + '<link rel="preload" href="skip.css"></head>'
    + '<body><style media="screen">.b{}</style>'
    + '<link rel="STYLESHEET" href="b.css"></body></html>',
  );
  assert.deepEqual(collectCssSources(doc, 'https://x.test/base/index.html'), [
    { kind: 'inline', index: 0, text: '.a{}', media: null },
    { kind: 'external', index: 1, href: 'a.css', url: 'https://cdn.test/sub/a.css', media: null },
    { kind: 'inline', index: 2, text: '.b{}', media: 'screen' },
    { kind: 'external', index: 3, href: 'b.css', url: 'https://cdn.test/sub/b.css', media: null },
  ]);
  assert.equal(resolveDocumentBaseUrl(doc, 'https://x.test/base/index.html'), 'https://cdn.test/sub/');
});

test('M44 collectCssSources: template-content and SVG styles stay in legacy positions', () => {
  const tplDoc = buildDocumentFromHtml(
    '<!doctype html><html><head>'
    + '<template><style>tpl</style></template><style>real</style></head>'
    + '<body><link rel="stylesheet" href="n.css"></body></html>',
  );
  assert.deepEqual(
    collectCssSources(tplDoc, 'https://x.test/').map((s) => (s.kind === 'inline' ? s.text : s.href)),
    ['tpl', 'real', 'n.css'],
  );

  const svgDoc = buildDocumentFromHtml(
    '<!doctype html><html><head></head><body>'
    + '<svg><style>.s{}</style></svg><style>body1</style>'
    + '<link rel="stylesheet" href="s.css"></body></html>',
  );
  assert.deepEqual(
    collectCssSources(svgDoc, 'https://x.test/').map((s) => (s.kind === 'inline' ? s.text : s.href)),
    ['.s{}', 'body1', 's.css'],
  );

  const skippedFirst = buildDocumentFromHtml(
    '<!doctype html><html><head><link rel="stylesheet" disabled href="no.css">'
    + '<link rel="stylesheet" href="yes.css"><style>s</style></head><body></body></html>',
  );
  assert.deepEqual(
    collectCssSources(skippedFirst, 'https://x.test/'),
    [
      { kind: 'external', index: 0, href: 'yes.css', url: 'https://x.test/yes.css', media: null },
      { kind: 'inline', index: 1, text: 's', media: null },
    ],
    'skipped links do not consume legacy indices',
  );
});

test('M44 collectCssSources: cross-kind template children merge at the template position (r2/P2-1)', () => {
  // A <style>/<link> inside <template> sorts at the template's position in
  // the legacy walk; merging by walk sequence number keeps cross-kind order
  // even though template children sit under a disconnected #fragment
  // parentNode chain (M44 r1 ancestor-chain ordering diverged here).
  const linkFirst = buildDocumentFromHtml(
    '<!doctype html><html><head>'
    + '<link rel="stylesheet" href="first.css"><template><style>tpl</style></template>'
    + '</head><body></body></html>',
  );
  assert.deepEqual(
    collectCssSources(linkFirst, 'https://x.test/').map((s) => (s.kind === 'inline' ? s.text : s.href)),
    ['first.css', 'tpl'],
    'link before template sorts before the template style',
  );

  const tplLinkFirst = buildDocumentFromHtml(
    '<!doctype html><html><head>'
    + '<template><link rel="stylesheet" href="tpl.css"></template><style>real</style>'
    + '</head><body></body></html>',
  );
  assert.deepEqual(
    collectCssSources(tplLinkFirst, 'https://x.test/').map((s) => (s.kind === 'inline' ? s.text : s.href)),
    ['tpl.css', 'real'],
    'template link sorts before the following real style',
  );

  const tplBetween = buildDocumentFromHtml(
    '<!doctype html><html><head><style>before</style>'
    + '<template><link rel="stylesheet" href="mid.css"><style>tplmid</style></template>'
    + '<link rel="stylesheet" href="after.css"></head><body></body></html>',
  );
  assert.deepEqual(
    collectCssSources(tplBetween, 'https://x.test/').map((s) => (s.kind === 'inline' ? s.text : s.href)),
    ['before', 'mid.css', 'tplmid', 'after.css'],
    'template-internal cross-kind order is preserved in place',
  );
});

test('M44 resolveDocumentBaseUrl/collectCssSources: unresolvable <base href> propagates resolveUrl null (r2/P2-2)', () => {
  // 'https://' is unparseable against the page base, so resolveUrl returns
  // null. Legacy behavior propagates that null (no silent fallback to the
  // page base): externals then resolve through resolveUrl's own default
  // base fallback, exactly like the legacy single walk did.
  const doc = buildDocumentFromHtml(
    '<!doctype html><html><head><base href="https://">'
    + '<link rel="stylesheet" href="a.css"><style>.x{}</style></head><body></body></html>',
  );
  assert.equal(resolveDocumentBaseUrl(doc, 'https://x.test/page.html'), null);
  assert.deepEqual(
    collectCssSources(doc, 'https://x.test/page.html').map((s) => (s.kind === 'external' ? s.url : s.text)),
    ['http://localhost/a.css', '.x{}'],
    'external URL resolves via resolveUrl default-base fallback (http://localhost/), not the page base',
  );
});

test('M44 resolveDocumentBaseUrl: first usable href wins, empty/no base falls back to page URL', () => {
  const multi = buildDocumentFromHtml(
    '<!doctype html><html><head><base><base href="  "><base href="https://ok.test/"></head><body></body></html>',
  );
  assert.equal(resolveDocumentBaseUrl(multi, 'https://x.test/'), 'https://ok.test/');

  const none = buildDocumentFromHtml(
    '<!doctype html><html><head></head><body><p>x</p></body></html>',
  );
  assert.equal(resolveDocumentBaseUrl(none, 'https://x.test/page.html'), 'https://x.test/page.html');
  assert.deepEqual(collectCssSources(none, 'https://x.test/'), []);
  assert.equal(resolveDocumentBaseUrl(null, 'https://x.test/page.html'), 'https://x.test/page.html');
  assert.deepEqual(collectCssSources(null, 'https://x.test/'), []);
});
