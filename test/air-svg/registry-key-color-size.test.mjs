// M1318: registry cache-key invariants across color / size / dpr contexts.
//
// Probes pinned by this file (all pure Node, no Chrome):
//  1. Same markup under different currentColor contexts (explicit color
//     option, authored root color, and caller customProps scopes) MUST NOT
//     silently collide into one cached bitmap; each distinct baked color
//     gets its own registry entry (distinct src/resourceId), its own
//     baked markup, and its own decode.
//  2. Different content (two distinct svg nodes with identical markup and
//     shared id/nodeId values) MUST NOT merge: keys are per-node-object
//     identity tokens, and each node keeps its own entry/resourceMap slot.
//  3. A cache hit returns the cached record (identical object) without a
//     second decode; get() with the same variant options agrees.
//  4. remove/dispose cleans entries: markDirty() bumps the version and
//     drops every variant of the node from entries + resourceMap;
//     clear()/dispose() empty entries, resourceMap and the raster cache.
//  5. Key-encoding robustness: colors containing separator characters
//     ('|', '&', '='), lone UTF-16 surrogates, and fractional/large
//     numeric spellings (width/height/dpr) never collapse two distinct
//     specs onto one variant id, never throw a raw URIError out of
//     ensure(), and never break get()/ensure() agreement.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createSvgResourceRegistry,
  SvgRegistryError,
} from '../../src/air-svg/registry.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { fakeDecoder } from './helpers.mjs';

const previousProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

const PREFIX = 'data:image/svg+xml;charset=utf-8,';
const CURRENT = '<svg viewBox="0 0 24 24"><path d="M0 0" fill="currentColor"/></svg>';

function setup(html, options = {}) {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  if (options.hostStyle !== undefined) {
    host.setAttribute('style', options.hostStyle);
  }
  host.innerHTML = html;
  doc.body.appendChild(host);
  const fake = fakeDecoder(options.behavior);
  const registry = createSvgResourceRegistry({
    doc,
    decodeImage: fake.decodeImage,
    ...(options.registryOptions || {}),
  });
  doc.flushDirtyBatch({ notify: false });
  return { doc, host, registry, fake };
}

function markupOf(call) {
  return decodeURIComponent(call.slice(PREFIX.length));
}

// --- 1. Different currentColor contexts do not collide --------------------

test('M1318 explicit currentColor variants (#111111 vs #222222) get distinct entries, markups and decodes', async () => {
  const { host, registry, fake } = setup(CURRENT);
  const svg = host.firstChild;

  const first = await registry.ensure(svg, { color: '#111111' });
  const second = await registry.ensure(svg, { color: '#222222' });

  assert.notEqual(second.src, first.src);
  assert.match(first.src, /%23111111/);
  assert.match(second.src, /%23222222/);
  assert.equal(fake.calls.length, 2, 'each color decodes its own markup');
  assert.match(markupOf(fake.calls[0]), /fill="#111111"/);
  assert.match(markupOf(fake.calls[1]), /fill="#222222"/);
  assert.equal(registry.resourceMap.get(first.src), first);
  assert.equal(registry.resourceMap.get(second.src), second);
  assert.equal(registry.get(svg, { color: '#111111' }).key, first.src);
  assert.equal(registry.get(svg, { color: '#222222' }).key, second.src);
  registry.dispose();
});

test('M1318 same var(--paper) token under different customProps scopes never shares a bitmap', async () => {
  const { host, registry, fake } = setup(CURRENT);
  const svg = host.firstChild;

  const first = await registry.ensure(svg, {
    color: 'var(--paper)',
    customProps: { '--paper': '#111111' },
  });
  const second = await registry.ensure(svg, {
    color: 'var(--paper)',
    customProps: { '--paper': '#222222' },
  });

  assert.notEqual(second.src, first.src);
  assert.equal(fake.calls.length, 2);
  assert.match(markupOf(fake.calls[0]), /#111111/);
  assert.match(markupOf(fake.calls[1]), /#222222/);
  // Map and object spellings of the same scope converge on the same entry.
  assert.equal(registry.get(svg, {
    color: 'var(--paper)',
    customProps: new Map([['--paper', '#111111']]),
  }).key, first.src);
  const again = await registry.ensure(svg, {
    color: 'var(--paper)',
    customProps: new Map([['--paper', '#111111']]),
  });
  assert.equal(again, first, 'identical scope reuses the settled entry object');
  assert.equal(fake.calls.length, 2);
  registry.dispose();
});

test('M1318 authored root color participates in the key: distinct roots never share an entry', async () => {
  const { host, registry, fake } = setup(
    '<svg viewBox="0 0 24 24" style="color: #111111"><path d="M0 0" fill="currentColor"/></svg>'
    + '<svg viewBox="0 0 24 24" style="color: #222222"><path d="M0 0" fill="currentColor"/></svg>',
  );
  const [a, b] = host.childNodes;
  const entryA = registry.get(a);
  const entryB = registry.get(b);
  assert.equal(entryA.color, '#111111');
  assert.equal(entryB.color, '#222222');
  assert.notEqual(entryA.key, entryB.key);

  const [resA, resB] = await Promise.all([registry.ensure(a), registry.ensure(b)]);
  assert.notEqual(resA.src, resB.src);
  assert.equal(fake.calls.length, 2);
  assert.match(markupOf(fake.calls[0]), /fill="#111111"/);
  assert.match(markupOf(fake.calls[1]), /fill="#222222"/);
  registry.dispose();
});

// --- 2. Different content sharing an id does not merge --------------------

test('M1318 distinct svg nodes with identical markup and shared id/nodeId keep distinct keys and slots', async () => {
  const { host, registry, fake } = setup(
    '<svg id="icon" viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>'
    + '<svg id="icon" viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>',
  );
  const [a, b] = host.childNodes;
  const entryA = registry.get(a);
  const entryB = registry.get(b);
  assert.ok(entryA && entryB);
  assert.notEqual(entryA, entryB);
  assert.notEqual(entryA.key, entryB.key);
  assert.equal(entryA.node, a);
  assert.equal(entryB.node, b);

  const [resA, resB] = await Promise.all([registry.ensure(a), registry.ensure(b)]);
  assert.equal(resA.src, entryA.key);
  assert.equal(resB.src, entryB.key);
  assert.notEqual(resA, resB);
  assert.equal(registry.resourceMap.get(entryA.key), resA);
  assert.equal(registry.resourceMap.get(entryB.key), resB);
  assert.equal(registry.size(), 2);
  // Shared markup may share one raster-cache decode; registry identity
  // must still be per-node regardless of decode sharing.
  assert.ok(fake.calls.length >= 1);
  registry.dispose();
});

// --- 3. Cache hit returns the cached record --------------------------------

test('M1318 repeated ensure() with identical variants returns the cached record without re-decoding', async () => {
  const { host, registry, fake } = setup(CURRENT);
  const svg = host.firstChild;

  const first = await registry.ensure(svg, { color: '#123456', dpr: 2 });
  const second = await registry.ensure(svg, { color: '#123456', dpr: 2 });
  assert.equal(second, first, 'cache hit returns the identical resource object');
  assert.equal(second.src, first.src);
  assert.equal(fake.calls.length, 1, 'no second decode on a cache hit');
  assert.equal(registry.get(svg, { color: '#123456', dpr: 2 }).resource, first);
  assert.equal(registry.resourceMap.get(first.src), first);

  // A different size context is a different variant, not a cache hit.
  const sized = await registry.ensure(svg, { color: '#123456', dpr: 2, width: 48 });
  assert.notEqual(sized.src, first.src);
  registry.dispose();
});

// --- 4. remove / dispose cleans entries ------------------------------------

test('M1318 markDirty() drops every variant of the node from entries and resourceMap', async () => {
  const { host, registry, fake } = setup(CURRENT);
  const svg = host.firstChild;
  const plain = await registry.ensure(svg);
  const colored = await registry.ensure(svg, { color: '#ff0000' });
  const scoped = await registry.ensure(svg, {
    color: 'var(--paper)',
    customProps: { '--paper': '#00ff00' },
  });
  assert.equal(registry.size(), 3, 'default + colored + scoped variants');
  assert.equal(registry.resourceMap.size, 3);

  assert.equal(registry.markDirty(svg), 1);
  for (const stale of [plain, colored, scoped]) {
    assert.equal(registry.resourceMap.has(stale.src), false, `stale ${stale.src} dropped`);
    assert.equal(registry.entries.has(stale.src), false);
  }
  assert.equal(registry.size(), 1, 'only the fresh default re-registration remains');
  assert.equal(registry.resourceMap.size, 0);
  const fresh = registry.get(svg);
  assert.ok(fresh);
  assert.equal(fresh.version, 2);
  assert.equal(fresh.status, 'pending');
  // The invalidated node re-decodes on next ensure.
  const callsBefore = fake.calls.length;
  await registry.ensure(svg);
  assert.ok(fake.calls.length > callsBefore);
  registry.dispose();
});

test('M1318 refresh() with a removed node drops its entries; clear() and dispose() empty both maps', async () => {
  const { doc, host, registry } = setup(
    `${CURRENT}<svg viewBox="0 0 10 10"><circle r="3"/></svg>`,
  );
  const [a, b] = host.childNodes;
  const resA = await registry.ensure(a);
  const resB = await registry.ensure(b);
  assert.equal(registry.size(), 2);

  a.remove();
  doc.flushDirtyBatch({ notify: false });
  const summary = registry.refresh();
  assert.equal(summary.removed, 1);
  assert.equal(registry.get(a), undefined);
  assert.equal(registry.entries.has(resA.src), false);
  assert.equal(registry.resourceMap.has(resA.src), false);
  assert.equal(registry.resourceMap.get(resB.src), resB);

  registry.clear();
  assert.equal(registry.size(), 0);
  assert.equal(registry.resourceMap.size, 0);
  assert.equal(registry.rasterCache.size(), 0);

  // Re-register B through refresh, then dispose cleans everything.
  const after = registry.refresh();
  assert.ok(after.added >= 1);
  const resB2 = await registry.ensure(b);
  assert.equal(registry.resourceMap.get(resB2.src), resB2);
  registry.dispose();
  assert.equal(registry.size(), 0);
  assert.equal(registry.resourceMap.size, 0);
  assert.equal(registry.rasterCache.size(), 0);
  assert.equal(registry.get(b), undefined);
  await assert.rejects(registry.ensure(b), (err) => err.code === 'DISPOSED');
});

// --- 5. Key-encoding robustness ---------------------------------------------

test('M1318 separator-bearing colors never collapse onto a scoped twin (color | scope boundary)', async () => {
  const { host, registry } = setup(CURRENT);
  const svg = host.firstChild;

  // A single crafted color containing the separator spelling must keep its
  // own identity and must never be readable as color 'a' + scope '--x=b'.
  await registry.ensure(svg, { color: 'a|b' }).catch(() => {});
  await registry.ensure(svg, { color: 'a', customProps: { '--x': 'b' } }).catch(() => {});

  const single = registry.get(svg, { color: 'a|b' });
  const scoped = registry.get(svg, { color: 'a', customProps: { '--x': 'b' } });
  assert.ok(single && scoped, 'both spelled variants registered');
  assert.notEqual(single.key, scoped.key);
  // And get() resolves each spelling back to its own entry.
  assert.equal(registry.entries.get(single.key), single);
  assert.equal(registry.entries.get(scoped.key), scoped);
  registry.dispose();
});

test('M1318 scope internals: values containing & and = never repartition into a different scope', async () => {
  const { host, registry } = setup(CURRENT);
  const svg = host.firstChild;

  await registry.ensure(svg, { color: 'red', customProps: { '--a': '1&--b=2' } });
  await registry.ensure(svg, { color: 'red', customProps: { '--a': '1', '--b': '2' } });

  const joined = registry.get(svg, { color: 'red', customProps: { '--a': '1&--b=2' } });
  const split = registry.get(svg, { color: 'red', customProps: { '--a': '1', '--b': '2' } });
  assert.ok(joined && split);
  assert.notEqual(joined.key, split.key);
  assert.equal(joined.scopeKey, '--a=1%26--b%3D2');
  assert.equal(split.scopeKey, '--a=1&--b=2');
  registry.dispose();
});

test('M1318 lone-surrogate color fails closed with a structured error and no raw URIError leak', async () => {
  const { host, registry } = setup(CURRENT);
  const svg = host.firstChild;

  // Pre-fix the key encoder threw a raw URIError out of ensure()/get()
  // before any entry existed. Post-fix the variant is registered under a
  // stable lone-surrogate-safe key and rejects with the raster cache's
  // structured SERIALIZE_FAILED contract (marked 'error', kept out of
  // resourceMap) — no URIError anywhere, and get() agrees with ensure().
  await assert.rejects(registry.ensure(svg, { color: '\uD800' }), (err) => {
    assert.equal(err && err.name, 'SvgRasterError');
    assert.equal(err && err.code, 'SERIALIZE_FAILED');
    assert.notEqual(err && err.message, 'URI malformed');
    return true;
  });
  const hostile = registry.get(svg, { color: '\uD800' });
  assert.ok(hostile, 'lone-surrogate variant has a stable keyed entry');
  assert.notEqual(hostile.key, registry.get(svg).key);
  assert.equal(hostile.status, 'error');
  assert.equal(registry.resourceMap.has(hostile.key), false);
  // The registry stays usable for well-formed variants afterwards.
  const ok = await registry.ensure(svg, { color: '#00ff00' });
  assert.match(ok.src, /%2300ff00/);
  registry.dispose();
});

test('M1318 size/dpr spellings: equal numerics share one variant, distinct numerics never merge', async () => {
  const { host, registry } = setup(CURRENT);
  const svg = host.firstChild;

  const a = await registry.ensure(svg, { width: 24, height: 24, dpr: 1 });
  const b = await registry.ensure(svg, { width: 24.0, height: 24.0, dpr: 1.0 });
  assert.equal(b, a, '24 and 24.0 are the same numeric spec: one variant, cache hit');

  const c = await registry.ensure(svg, { width: 24.5, height: 24, dpr: 1 });
  assert.notEqual(c.src, a.src);
  const d = await registry.ensure(svg, { width: 24, height: 24, dpr: 1.5 });
  assert.notEqual(d.src, a.src);
  assert.notEqual(d.src, c.src);
  assert.equal(registry.get(svg, { width: 24.5, height: 24, dpr: 1 }).key, c.src);
  assert.equal(registry.get(svg, { width: 24, height: 24, dpr: 1.5 }).key, d.src);
  registry.dispose();
});

test('M1318 emoji (paired surrogate) color keys distinctly from its escaped spelling', async () => {
  const { host, registry } = setup(CURRENT);
  const svg = host.firstChild;
  const emoji = '\uD83D\uDE00';
  const first = await registry.ensure(svg, { color: emoji }).catch((err) => err);
  const second = await registry.ensure(svg, { color: '%F0%9F%98%80' }).catch((err) => err);
  // Either spelling may fail closed at serialization (not a safe CSS
  // color); what must hold is that they never share one registry entry.
  const e1 = registry.get(svg, { color: emoji });
  const e2 = registry.get(svg, { color: '%F0%9F%98%80' });
  if (e1 && e2) assert.notEqual(e1.key, e2.key);
  if (first && second && first.src && second.src) assert.notEqual(first.src, second.src);
  registry.dispose();
});
