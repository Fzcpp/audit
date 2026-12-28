import test from 'node:test';
import assert from 'node:assert/strict';

import {
  VURLSearchParams,
  createURLConstructor,
} from '../../src/air-webhost/url.mjs';

test('URLSearchParams reads location-style query strings (?game=...&mode=...)', () => {
  const { URL } = createURLConstructor();
  for (const search of ['?game=boxhead&mode=coop', '?game=clash-royale&mode=1v1&tag=a&tag=b']) {
    const params = new VURLSearchParams(search);
    assert.equal(params.get('game'), search.includes('clash') ? 'clash-royale' : 'boxhead');
    assert.ok(params.has('mode'));
  }
  const nested = new URL('https://hub.example/play?game=boxhead&mode=dm#hud');
  assert.equal(nested.searchParams.get('game'), 'boxhead');
  assert.equal(nested.searchParams.get('mode'), 'dm');
  assert.equal(new VURLSearchParams(nested.search).get('mode'), 'dm');
  assert.equal(new VURLSearchParams(nested.searchParams).get('game'), 'boxhead');
});

test('URLSearchParams iteration: keys/values/entries/forEach/Symbol.iterator agree', () => {
  const p = new VURLSearchParams('b=2&a=1&b=3');
  assert.deepEqual([...p.keys()], ['b', 'a', 'b']);
  assert.deepEqual([...p.values()], ['2', '1', '3']);
  assert.deepEqual([...p.entries()], [['b', '2'], ['a', '1'], ['b', '3']]);
  assert.deepEqual([...p], [['b', '2'], ['a', '1'], ['b', '3']]);
  const seen = [];
  p.forEach((value, key, self) => {
    seen.push([key, value]);
    assert.equal(self, p);
  });
  assert.deepEqual(seen, [['b', '2'], ['a', '1'], ['b', '3']]);
  // forEach thisArg arrives as `this`.
  const marker = { tag: 'ctx' };
  let observed = null;
  p.forEach(function () { observed = this; }, marker);
  assert.equal(observed, marker);
  assert.throws(() => p.forEach(null), TypeError);
});

test('URLSearchParams mutation sequences keep order (append vs set vs delete)', () => {
  const p = new VURLSearchParams();
  p.append('a', '1');
  p.append('b', '2');
  p.append('a', '3');
  assert.equal(p.toString(), 'a=1&b=2&a=3');
  p.set('a', '9');
  assert.equal(p.toString(), 'a=9&b=2');
  p.set('c', '4');
  assert.equal(p.toString(), 'a=9&b=2&c=4');
  p.delete('b');
  assert.equal(p.toString(), 'a=9&c=4');
  assert.equal(p.size, 2);
});

test('URLSearchParams copy constructor is independent of the source', () => {
  const src = new VURLSearchParams('x=1&y=2');
  const copy = new VURLSearchParams(src);
  copy.append('z', '3');
  copy.set('x', '9');
  assert.equal(src.toString(), 'x=1&y=2');
  assert.equal(copy.toString(), 'x=9&y=2&z=3');
});

test('VURLSearchParams: string pair entries are rejected like native (length-2 strings included)', () => {
  assert.throws(() => new VURLSearchParams(['ab']), TypeError);
  assert.throws(() => new VURLSearchParams(['a']), TypeError);
  assert.throws(() => new VURLSearchParams([null]), TypeError);
  assert.throws(() => new VURLSearchParams([123]), TypeError);
  assert.throws(() => new VURLSearchParams([['a', 'b', 'c']]), TypeError);
  assert.throws(() => new VURLSearchParams([{ 0: 'a', 1: 'b', length: 2 }]), TypeError);
  assert.throws(() => new VURLSearchParams(new Set(['ab'])), TypeError);
  function* gen() { yield 'ab'; }
  assert.throws(() => new VURLSearchParams(gen()), TypeError);
  assert.equal(new VURLSearchParams([new Set(['a', 'b'])]).toString(), 'a=b');
  assert.equal(new VURLSearchParams([[1n, 2n]]).toString(), '1=2');
  assert.equal(new VURLSearchParams(123).toString(), '123=');
});

test('URL live searchParams reflects search setter swaps (identity preserved)', () => {
  const { URL } = createURLConstructor();
  const u = new URL('https://game.example/index.html?level=1');
  const sp = u.searchParams;
  assert.equal(sp.get('level'), '1');
  u.search = '?level=2&mode=coop';
  assert.equal(sp.get('level'), '2');
  assert.equal(sp.get('mode'), 'coop');
  assert.equal(u.searchParams, sp);
  sp.append('mode', 'dm');
  assert.deepEqual(sp.getAll('mode'), ['coop', 'dm']);
  assert.equal(u.href, 'https://game.example/index.html?level=2&mode=coop&mode=dm');
});

test('createObjectURL + fetch-shaped resolution through the registry (loader flow)', async () => {
  const { URL, blobRegistry } = createURLConstructor();
  // Minimal fetch wrapper mirroring how a host fetch resolves blob: URLs
  // through the registry (the exact hook shape fetch injectors consult).
  async function fetchBlob(url) {
    const blob = blobRegistry.resolveBlobUrl(url);
    if (!blob) throw new TypeError('Failed to fetch blob URL');
    return { blob, text: await blob.text() };
  }
  const glbBytes = new Uint8Array([0x67, 0x6c, 0x54, 0x46]); // 'glTF'
  const blob = new Blob([glbBytes], { type: 'model/gltf-binary' });
  const url = URL.createObjectURL(blob);
  const res = await fetchBlob(url);
  assert.equal(res.blob, blob);
  assert.equal(res.text, 'glTF');
  URL.revokeObjectURL(url);
  await assert.rejects(() => fetchBlob(url), TypeError);
  // Revoking an unrelated URL does not disturb live entries.
  const url2 = URL.createObjectURL(blob);
  URL.revokeObjectURL('blob:nodedata:never-registered');
  assert.equal(blobRegistry.resolveBlobUrl(url2), blob);
});

test('VURLSearchParams percent-decodes UTF-8 sequences and re-encodes on write', () => {
  const p = new VURLSearchParams('name=%E4%B8%AD%E6%96%87&city=Z%C3%BCrich');
  assert.equal(p.get('name'), '中文');
  assert.equal(p.get('city'), 'Zürich');
  assert.equal(p.toString(), 'name=%E4%B8%AD%E6%96%87&city=Z%C3%BCrich');
  const q = new VURLSearchParams();
  q.append('name', '中文');
  assert.equal(q.toString(), 'name=%E4%B8%AD%E6%96%87');
  assert.equal(new VURLSearchParams(q.toString()).get('name'), '中文');
});
