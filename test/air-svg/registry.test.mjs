import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createSvgResourceRegistry,
  SvgRegistryError,
} from '../../src/air-svg/registry.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { parseSvg, makeDoc, deferred, fakeDecoder } from './helpers.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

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

const SIMPLE = '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>';
const PREFIX = 'data:image/svg+xml;charset=utf-8,';

function setup(html, options = {}) {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = html;
  doc.body.appendChild(host);
  const fake = fakeDecoder(options.behavior);
  const registry = createSvgResourceRegistry({
    doc,
    decodeImage: fake.decodeImage,
    ...(options.registryOptions || {}),
  });
  // Drain setup-time dirty records (innerHTML build + append) so later
  // flushes only deliver deliberate mutations.
  doc.flushDirtyBatch({ notify: false });
  return { doc, host, registry, fake };
}

test('registry scans the document and registers one pending entry per svg without decoding', () => {
  const { host, registry, fake } = setup(`${SIMPLE}<svg viewBox="0 0 10 10"><circle r="3"/></svg>`);
  assert.equal(registry.size(), 2);
  assert.equal(fake.calls.length, 0);
  assert.equal(registry.resourceMap.size, 0);
  const first = host.childNodes[0];
  const second = host.childNodes[1];
  const e1 = registry.get(first);
  const e2 = registry.get(second);
  assert.ok(e1 && e2);
  assert.equal(e1.status, 'pending');
  assert.equal(e1.node, first);
  assert.equal(e1.width, 24);
  assert.equal(e1.height, 24);
  assert.equal(e2.width, 10);
  assert.equal(registry.entries instanceof Map, true);
  assert.equal(registry.entries.get(e1.key), e1);
  assert.equal(registry.has(first), true);
  assert.equal(registry.entries.size, 2);
});

test('registry finds deeply nested svg nodes and ignores non-svg elements', () => {
  const { host, registry } = setup(
    '<div><section><span><svg viewBox="0 0 6 6"><rect width="2" height="2"/></svg></span></section></div>'
    + '<div><p>hello</p></div>',
  );
  const svg = host.firstChild.firstChild.firstChild.firstChild;
  assert.equal(registry.size(), 1);
  assert.equal(registry.get(svg).width, 6);
  assert.deepEqual(registry.nodes(), [svg]);
});

test('a nested inline svg gets its own entry independent of the outer svg', async () => {
  const { host, registry, fake } = setup(
    '<svg viewBox="0 0 24 24"><path d="M0 0"/>'
    + '<svg viewBox="0 0 8 8"><rect width="2" height="2"/></svg></svg>',
  );
  const outer = host.firstChild;
  const inner = outer.childNodes[1];
  assert.equal(registry.size(), 2);
  const innerEntry = registry.get(inner);
  assert.equal(innerEntry.width, 8);
  assert.notEqual(innerEntry.key, registry.get(outer).key);
  const innerResource = await registry.ensure(inner);
  assert.equal(fake.calls.length, 1);
  assert.equal(innerResource.width, 8);
  assert.equal(registry.get(outer).status, 'pending');
  // The outer svg serializes the inner svg's subtree, so it is invalidated too.
  assert.equal(registry.markDirty(inner), 2);
  assert.equal(registry.get(inner).version, 2);
  assert.equal(registry.get(outer).version, 2);
  assert.equal(registry.get(outer).status, 'pending');
  assert.equal(registry.resourceMap.has(innerResource.src), false);
  assert.equal(registry.resourceMap.size, 0);
  const outerResource = await registry.ensure(outer);
  assert.equal(outerResource.width, 24);
  assert.equal(fake.calls.length, 2);
});

test('keys are deterministic per node, size, dpr, color and version', async () => {
  const { host, registry } = setup(SIMPLE);
  const svg = host.firstChild;
  const entry = registry.get(svg);
  assert.match(entry.key, /^svg:n\d+:24x24@1\|\|v1$/);
  const token = entry.key.split(':')[1];
  assert.match(token, /^n\d+$/);
  assert.equal(registry.get(svg).key, entry.key);
  const stable = registry.get(svg).key;
  assert.equal(stable, entry.key);
  const dpr2 = await registry.ensure(svg, { dpr: 2 });
  assert.match(dpr2.src, /^svg:n\d+:24x24@2\|\|v1$/);
  const sized = await registry.ensure(svg, { width: 48, height: 12 });
  assert.match(sized.src, /:48x12@1\|/);
  const colored = await registry.ensure(svg, { color: '#ff0000' });
  assert.match(colored.src, /\|%23ff0000\|v1$/);
  assert.notEqual(dpr2.src, sized.src);
  assert.notEqual(sized.src, colored.src);
  assert.equal(registry.size(), 4);
});

test('ensure rasterizes lazily through decodeImage and populates resourceMap', async () => {
  const { host, registry, fake } = setup(SIMPLE);
  const svg = host.firstChild;
  assert.equal(fake.calls.length, 0);
  assert.equal(registry.resourceMap.size, 0);
  const resource = await registry.ensure(svg);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.requests.length, 1);
  assert.deepEqual(fake.requests[0], { width: 24, height: 24, dpr: 1 });
  assert.ok(fake.calls[0].startsWith(PREFIX));
  const markup = decodeURIComponent(fake.calls[0].slice(PREFIX.length));
  assert.match(markup, /<svg[^>]*width="24" height="24"/);
  assert.equal(resource.image.startsWith('img:'), true);
  assert.equal(resource.width, 24);
  assert.equal(resource.height, 24);
  assert.equal(resource.naturalWidth, 24);
  assert.equal(resource.naturalHeight, 24);
  assert.equal(resource.src, registry.get(svg).key);
  assert.equal(resource.resourceId, resource.src);
  assert.equal(registry.resourceMap.get(resource.src), resource);
  assert.equal(registry.get(svg).status, 'ready');
  assert.equal(registry.get(svg).resource, resource);
  const second = await registry.ensure(svg);
  assert.equal(second, resource);
  assert.equal(fake.calls.length, 1);
});

test('ensureAll decodes pending entries and resolves with the resourceMap', async () => {
  const { registry, fake } = setup(
    `${SIMPLE}<svg viewBox="0 0 10 10"><circle r="3"/></svg><p>none</p>`,
  );
  assert.equal(registry.size(), 2);
  const map = await registry.ensureAll();
  assert.equal(map, registry.resourceMap);
  assert.equal(map.size, 2);
  assert.equal(fake.calls.length, 2);
  for (const [key, resource] of map) {
    assert.equal(resource.src, key);
    assert.equal(resource.resourceId, key);
    assert.equal(typeof resource.image, 'string');
    assert.ok(resource.width > 0);
    assert.equal(registry.get(resourceMapNode(registry, key)).status, 'ready');
  }
  await registry.ensureAll();
  assert.equal(fake.calls.length, 2);
});

function resourceMapNode(registry, key) {
  return registry.entries.get(key).node;
}

test('get() accepts variant options and returns undefined for unknown nodes', async () => {
  const { doc, host, registry } = setup(SIMPLE);
  const svg = host.firstChild;
  assert.equal(registry.get(doc.createElement('div')), undefined);
  assert.equal(registry.get(null), undefined);
  assert.equal(registry.get(svg, { dpr: 2 }), undefined);
  await registry.ensure(svg, { dpr: 2 });
  const variant = registry.get(svg, { dpr: 2 });
  assert.ok(variant);
  assert.equal(variant.dpr, 2);
  assert.equal(variant.status, 'ready');
  assert.equal(registry.get(svg).dpr, 1);
  assert.equal(registry.has(svg, { dpr: 2 }), true);
  assert.equal(registry.has(svg, { dpr: 3 }), false);
});

test('ensure rejects non-svg, foreign and detached svg nodes fail-closed', async () => {
  const { doc, host, registry } = setup(SIMPLE);
  const div = doc.createElement('div');
  await assert.rejects(registry.ensure(div), (err) => {
    assert.ok(err instanceof SvgRegistryError);
    assert.equal(err.code, 'NOT_SVG');
    return true;
  });
  await assert.rejects(registry.ensure(null), /<svg> node is required/);
  const foreign = parseSvg(makeDoc(), SIMPLE);
  await assert.rejects(registry.ensure(foreign), (err) => err.code === 'NOT_IN_DOCUMENT');
  const detached = doc.createElement('svg');
  detached.setAttribute('viewBox', '0 0 4 4');
  await assert.rejects(registry.ensure(detached), (err) => err.code === 'NOT_IN_DOCUMENT');
  assert.equal(registry.get(host.firstChild).status, 'pending');
});

test('constructor requires a doc and a decodeImage function', () => {
  const doc = makeDoc();
  assert.throws(() => createSvgResourceRegistry(), /options object|doc/);
  assert.throws(() => createSvgResourceRegistry({ decodeImage: async () => ({}) }), /doc/);
  assert.throws(() => createSvgResourceRegistry({ doc }), /decodeImage/);
  assert.throws(() => createSvgResourceRegistry({ doc, decodeImage: 'nope' }), /decodeImage/);
  assert.throws(
    () => createSvgResourceRegistry({ doc, decodeImage: async () => ({}), maxEntries: 0 }),
    /maxEntries/,
  );
  assert.throws(
    () => createSvgResourceRegistry({ doc, decodeImage: async () => ({}), maxEntries: -2 }),
    /maxEntries/,
  );
  assert.throws(
    () => createSvgResourceRegistry({ doc, decodeImage: async () => ({}), resolveStyle: 42 }),
    /resolveStyle/,
  );
});

test('decode failure marks the entry error, stays out of resourceMap, and retries', async () => {
  let attempts = 0;
  const { host, registry } = setup(SIMPLE, {
    behavior: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('codec exploded');
      return { image: 'recovered', width: 24, height: 24 };
    },
  });
  const svg = host.firstChild;
  await assert.rejects(registry.ensure(svg), (err) => {
    assert.equal(err.code, 'DECODE_FAILED');
    assert.match(err.message, /codec exploded/);
    return true;
  });
  const entry = registry.get(svg);
  assert.equal(entry.status, 'error');
  assert.equal(entry.error.code, 'DECODE_FAILED');
  assert.equal(registry.resourceMap.has(entry.key), false);
  assert.equal(registry.resourceMap.size, 0);
  const resource = await registry.ensure(svg);
  assert.equal(resource.image, 'recovered');
  assert.equal(attempts, 2);
  assert.equal(registry.get(svg).status, 'ready');
  assert.equal(registry.resourceMap.size, 1);
});

test('ensureAll failure drains all entries, rejects with first failure error (never Promise), and emits no unhandledRejection', async () => {
  const firstBoom = new Error('boom-first');
  const secondBoom = new Error('boom-third');
  const order = [];
  let secondFinished = false;
  let thirdFinished = false;
  const { registry } = setup(
    `${SIMPLE}<svg viewBox="0 0 20 20"><rect width="4" height="4"/></svg><svg viewBox="0 0 30 30"><circle r="5"/></svg>`,
    {
      behavior: async (src, callNumber) => {
        order.push(callNumber);
        if (callNumber === 1) {
          throw firstBoom;
        }
        if (callNumber === 2) {
          await new Promise((r) => setTimeout(r, 20));
          secondFinished = true;
          return { image: 'img:delayed', width: 20, height: 20 };
        }
        await new Promise((r) => setTimeout(r, 5));
        thirdFinished = true;
        throw secondBoom;
      },
    },
  );
  assert.equal(registry.size(), 3);

  let unhandledCount = 0;
  const onUnhandled = () => { unhandledCount += 1; };
  process.on('unhandledRejection', onUnhandled);
  try {
    await assert.rejects(registry.ensureAll(), (e) => {
      assert.ok(e instanceof Error);
      assert.equal(e instanceof Promise, false);
      assert.notEqual(e, secondBoom);
      assert.equal(e.code, 'DECODE_FAILED');
      assert.equal(e.cause, firstBoom);
      assert.equal(secondFinished, true, 'item 1 delayed decode must finish before ensureAll rejects');
      assert.equal(thirdFinished, true, 'item 2 decode must be attempted and finish before ensureAll rejects');
      assert.deepEqual(order, [1, 2, 3], 'all entries attempted in snapshot order');
      return true;
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(unhandledCount, 0, 'detached recursive rejection must never surface as unhandledRejection');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('an svg without determinable size registers an error entry and rejects BAD_DIMENSIONS', async () => {
  const { host, registry, fake } = setup('<svg><path d="M0 0"/></svg>');
  const svg = host.firstChild;
  const entry = registry.get(svg);
  assert.ok(entry);
  assert.equal(entry.status, 'error');
  assert.equal(entry.error.code, 'BAD_DIMENSIONS');
  assert.equal(entry.width, null);
  assert.match(entry.key, /:autoxauto@/);
  assert.equal(registry.resourceMap.size, 0);
  await assert.rejects(registry.ensure(svg), (err) => err.code === 'BAD_DIMENSIONS');
  assert.equal(fake.calls.length, 0);
  const sized = await registry.ensure(svg, { width: 12, height: 9 });
  assert.equal(sized.width, 12);
  assert.equal(sized.height, 9);
  assert.equal(registry.resourceMap.has(sized.src), true);
  assert.equal(fake.calls.length, 1);
});

test('explicit width/height attributes drive the default variant size', async () => {
  const { host, registry } = setup(
    '<svg width="32" height="16" viewBox="0 0 100 100"><rect width="4" height="4"/></svg>',
  );
  const svg = host.firstChild;
  const entry = registry.get(svg);
  assert.equal(entry.width, 32);
  assert.equal(entry.height, 16);
  const resource = await registry.ensure(svg);
  assert.equal(resource.width, 32);
  assert.equal(resource.naturalWidth, 32);
});

test('markDirty invalidates the node and all variants, bumps version, forces re-decode', async () => {
  const { host, registry, fake } = setup(SIMPLE);
  const otherSvg = parseSvg(makeDoc(), '<svg viewBox="0 0 10 10"><circle r="3"/></svg>');
  const svg = host.firstChild;
  const first = await registry.ensure(svg);
  await registry.ensure(svg, { dpr: 2 });
  assert.equal(registry.size(), 2);
  assert.equal(fake.calls.length, 2);
  assert.equal(registry.markDirty(svg), 1);
  assert.equal(registry.size(), 1);
  assert.equal(registry.resourceMap.size, 0);
  const entry = registry.get(svg);
  assert.equal(entry.version, 2);
  assert.equal(entry.status, 'pending');
  assert.notEqual(entry.key, first.src);
  assert.match(entry.key, /\|v2$/);
  const fresh = await registry.ensure(svg);
  assert.equal(fake.calls.length, 3);
  assert.equal(fresh.src, entry.key);
  assert.equal(registry.get(otherSvg), undefined);
  assert.equal(registry.markDirty(otherSvg), 0);
  assert.equal(registry.markDirty(null), 0);
});

test('markDirty on a descendant invalidates its svg ancestor only', async () => {
  const { host, registry, fake } = setup(
    `${SIMPLE}<svg viewBox="0 0 10 10"><circle r="3"/></svg>`,
  );
  const svg = host.childNodes[0];
  const other = host.childNodes[1];
  await registry.ensure(svg);
  await registry.ensure(other);
  assert.equal(fake.calls.length, 2);
  assert.equal(registry.markDirty(svg.firstChild), 1);
  assert.equal(registry.get(svg).version, 2);
  assert.equal(registry.get(svg).status, 'pending');
  assert.equal(registry.get(other).status, 'ready');
  assert.equal(registry.resourceMap.size, 1);
});

test('document dirty batches invalidate touched svgs without decoding', async () => {
  const { doc, host, registry, fake } = setup(
    `${SIMPLE}<svg viewBox="0 0 10 10"><circle r="3"/></svg>`,
  );
  const svg = host.childNodes[0];
  const other = host.childNodes[1];
  await registry.ensure(svg);
  await registry.ensure(other);
  assert.equal(fake.calls.length, 2);
  svg.firstChild.setAttribute('fill', 'blue');
  assert.equal(doc.dirtyPendingCount > 0, true);
  doc.flushDirtyBatch();
  assert.equal(fake.calls.length, 2);
  assert.equal(registry.get(svg).version, 2);
  assert.equal(registry.get(svg).status, 'pending');
  assert.equal(registry.get(other).status, 'ready');
  assert.equal(registry.resourceMap.has(registry.get(svg).key), false);
  assert.equal(registry.resourceMap.size, 1);
  const resource = await registry.ensure(svg);
  assert.equal(fake.calls.length, 3);
  const markup = decodeURIComponent(fake.calls[2].slice(PREFIX.length));
  assert.match(markup, /fill="blue"/);
  assert.equal(resource.src, registry.get(svg).key);
});

test('dirty batches register newly inserted svg subtrees', async () => {
  const { doc, registry, fake } = setup(SIMPLE);
  const holder = doc.createElement('div');
  holder.innerHTML = '<svg viewBox="0 0 5 5"><rect width="1" height="1"/></svg>';
  const inserted = holder.firstChild;
  doc.body.appendChild(holder);
  doc.flushDirtyBatch();
  const entry = registry.get(inserted);
  assert.ok(entry);
  assert.equal(entry.width, 5);
  assert.equal(entry.status, 'pending');
  assert.equal(fake.calls.length, 0);
  assert.equal(registry.size(), 2);
});

test('dirty batches drop svg nodes removed from the tree', async () => {
  const { doc, host, registry } = setup(SIMPLE);
  const svg = host.firstChild;
  await registry.ensure(svg);
  assert.equal(registry.size(), 1);
  host.removeChild(svg);
  doc.flushDirtyBatch();
  assert.equal(registry.size(), 0);
  assert.equal(registry.get(svg), undefined);
  assert.equal(registry.resourceMap.size, 0);
});

test('refresh reconciles silent mutations, additions and removals', async () => {
  const { doc, host, registry, fake } = setup(SIMPLE);
  const svg = host.firstChild;
  const before = (await registry.ensure(svg)).src;
  svg.firstChild.setAttribute('fill', 'green');
  doc.flushDirtyBatch({ notify: false });
  let summary = registry.refresh();
  assert.equal(summary.changed, 1);
  assert.equal(summary.added, 0);
  assert.equal(registry.get(svg).version, 2);
  assert.equal(registry.resourceMap.has(before), false);
  const resource = await registry.ensure(svg);
  assert.equal(fake.calls.length, 2);
  const markup = decodeURIComponent(fake.calls[1].slice(PREFIX.length));
  assert.match(markup, /fill="green"/);
  assert.equal(resource.src, registry.get(svg).key);

  const holder = doc.createElement('div');
  holder.innerHTML = '<svg viewBox="0 0 7 7"><rect width="1" height="1"/></svg>';
  doc.body.appendChild(holder);
  doc.flushDirtyBatch({ notify: false });
  summary = registry.refresh();
  assert.equal(summary.added, 1);
  assert.ok(registry.get(holder.firstChild));

  doc.body.removeChild(holder);
  svg.remove();
  doc.flushDirtyBatch({ notify: false });
  summary = registry.refresh();
  assert.equal(summary.removed, 2);
  assert.equal(registry.size(), 0);
  assert.equal(registry.resourceMap.size, 0);
});

test('refresh with a new root rebinds and drops the old entries', async () => {
  const { registry, fake } = setup(SIMPLE);
  const doc2 = makeDoc();
  const host2 = doc2.createElement('div');
  host2.innerHTML = '<svg viewBox="0 0 9 9"><rect width="3" height="3"/></svg>';
  doc2.body.appendChild(host2);
  const summary = registry.refresh(doc2);
  assert.equal(summary.doc, doc2);
  assert.equal(registry.doc, doc2);
  assert.equal(registry.size(), 1);
  const svg2 = host2.firstChild;
  assert.equal(registry.get(svg2).width, 9);
  const resource = await registry.ensure(svg2);
  assert.equal(resource.width, 9);
  assert.equal(fake.calls.length, 1);
});

test('scan() reconciles again and reports capped-out nodes', () => {
  const { doc, registry } = setup(SIMPLE, { registryOptions: { maxEntries: 1 } });
  const holder = doc.createElement('div');
  holder.innerHTML = '<svg viewBox="0 0 4 4"><rect width="1" height="1"/></svg>'
    + '<svg viewBox="0 0 6 6"><rect width="1" height="1"/></svg>';
  doc.body.appendChild(holder);
  doc.flushDirtyBatch({ notify: false });
  const summary = registry.scan();
  assert.equal(registry.size(), 1);
  assert.equal(summary.errors.length, 2);
  assert.equal(summary.errors[0].error.code, 'CAP_EXCEEDED');
  assert.equal(summary.errors[1].error.code, 'CAP_EXCEEDED');
});

test('maxEntries caps scan registration and ensure rejects when all entries are pending', async () => {
  const { host, registry } = setup(
    `${SIMPLE}<svg viewBox="0 0 10 10"><circle r="3"/></svg><svg viewBox="0 0 6 6"><rect width="1" height="1"/></svg>`,
    { registryOptions: { maxEntries: 2 } },
  );
  assert.equal(registry.size(), 2);
  assert.equal(registry.get(host.childNodes[2]), undefined);
  const svg = host.childNodes[0];
  await assert.rejects(registry.ensure(svg, { dpr: 2 }), (err) => {
    assert.ok(err instanceof SvgRegistryError);
    assert.equal(err.code, 'CAP_EXCEEDED');
    return true;
  });
  await registry.ensure(svg);
  const variant = await registry.ensure(svg, { dpr: 2 });
  assert.match(variant.src, /@2\|/);
  assert.equal(registry.size(), 2);
});

test('ensure evicts the least recently used settled entry at the cap', async () => {
  const { host, registry, fake } = setup(
    `<svg viewBox="0 0 10 10"><circle r="3"/></svg><svg viewBox="0 0 6 6"><rect width="1" height="1"/></svg>${SIMPLE}`,
    { registryOptions: { maxEntries: 2 } },
  );
  const [a, b] = host.childNodes;
  assert.equal(registry.size(), 2);
  await registry.ensure(a);
  await registry.ensure(b);
  assert.equal(registry.resourceMap.size, 2);
  await registry.ensure(a);
  const third = host.childNodes[2];
  await registry.ensure(third);
  assert.equal(registry.size(), 2);
  assert.equal(registry.get(b), undefined);
  assert.equal(registry.get(a).status, 'ready');
  assert.equal(registry.get(third).status, 'ready');
  assert.equal(fake.calls.length, 3);
});

test('dispose unsubscribes, clears maps and cache, and fails closed afterwards', async () => {
  const { doc, host, registry, fake } = setup(SIMPLE);
  const svg = host.firstChild;
  await registry.ensure(svg);
  assert.equal(registry.rasterCache.size(), 1);
  registry.dispose();
  assert.equal(registry.disposed, true);
  assert.equal(registry.size(), 0);
  assert.equal(registry.resourceMap.size, 0);
  assert.equal(registry.rasterCache.size(), 0);
  assert.equal(doc._dirtySubscribers.size, 0);
  assert.equal(registry.get(svg), undefined);
  await assert.rejects(registry.ensure(svg), (err) => err.code === 'DISPOSED');
  assert.throws(() => registry.scan(), (err) => err.code === 'DISPOSED');
  assert.throws(() => registry.refresh(), (err) => err.code === 'DISPOSED');
  registry.dispose();
  assert.equal(registry.disposed, true);
  assert.equal(fake.calls.length, 1);
});

test('dispose during an in-flight decode rejects the waiter with STALE', async () => {
  const gate = deferred();
  const { host, registry } = setup(SIMPLE, {
    behavior: async () => {
      await gate.promise;
      return { image: 'late', width: 24, height: 24 };
    },
  });
  const svg = host.firstChild;
  const pending = registry.ensure(svg);
  registry.dispose();
  gate.resolve();
  await assert.rejects(pending, (err) => {
    assert.equal(err.code === 'STALE' || err.code === 'DISPOSED', true);
    return true;
  });
  assert.equal(registry.size(), 0);
  assert.equal(registry.resourceMap.size, 0);
});

test('markDirty during an in-flight decode rejects and re-registers a fresh entry', async () => {
  const gate = deferred();
  let decodes = 0;
  const { host, registry } = setup(SIMPLE, {
    behavior: async (src, count, request) => {
      decodes += 1;
      if (decodes === 1) await gate.promise;
      return { image: 'img' + decodes, width: request.width, height: request.height };
    },
  });
  const svg = host.firstChild;
  const pending = registry.ensure(svg);
  await Promise.resolve();
  assert.equal(registry.markDirty(svg), 1);
  gate.resolve();
  await assert.rejects(pending, (err) => err.code === 'STALE');
  assert.equal(registry.get(svg).version, 2);
  assert.equal(registry.get(svg).status, 'pending');
  const resource = await registry.ensure(svg);
  assert.equal(resource.image, 'img2');
  assert.equal(decodes, 2);
});

test('duplicate variant ensure calls share one decode', async () => {
  const gate = deferred();
  let decodes = 0;
  const { host, registry } = setup(SIMPLE, {
    behavior: async () => {
      decodes += 1;
      await gate.promise;
      return { image: 'shared', width: 24, height: 24 };
    },
  });
  const svg = host.firstChild;
  const p1 = registry.ensure(svg);
  const p2 = registry.ensure(svg);
  const p3 = registry.ensure(svg, {});
  gate.resolve();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(decodes, 1);
  assert.equal(r1, r2);
  assert.equal(r2, r3);
});

test('registry default dpr and per-variant color reach decodeImage requests', async () => {
  const { host, registry, fake } = setup(SIMPLE, {
    registryOptions: { dpr: 2 },
  });
  const svg = host.firstChild;
  assert.equal(registry.get(svg).dpr, 2);
  const resource = await registry.ensure(svg);
  assert.deepEqual(fake.requests[0], { width: 48, height: 48, dpr: 2 });
  assert.equal(resource.width, 24);
  assert.equal(resource.naturalWidth, 48);
  await registry.ensure(svg, { color: '#123456' });
  assert.deepEqual(fake.requests[1], { width: 48, height: 48, dpr: 2 });
  const markup = decodeURIComponent(fake.calls[1].slice(PREFIX.length));
  assert.match(markup, /color="#123456"/);
});

test('registry root color from inline style participates in keys', async () => {
  const { host, registry } = setup(
    '<svg viewBox="0 0 24 24" style="color: rgb(1, 2, 3)"><path d="M0 0" fill="currentColor"/></svg>',
  );
  const svg = host.firstChild;
  const entry = registry.get(svg);
  assert.match(entry.key, /\|rgb\(1%2C%202%2C%203\)\|v1$/);
  assert.equal(entry.color, 'rgb(1, 2, 3)');
  await registry.ensure(svg);
  assert.equal(registry.get(svg).status, 'ready');
});

test('resolveStyle is forwarded to rasterization and drives colors', async () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><path class="icon" d="M0 0" fill="red"/></svg>';
  doc.body.appendChild(host);
  const path = host.firstChild.firstChild;
  const fake = fakeDecoder();
  const registry = createSvgResourceRegistry({
    doc,
    decodeImage: fake.decodeImage,
    resolveStyle: new Map([[path, { fill: '#00ff00' }]]),
  });
  await registry.ensure(host.firstChild);
  assert.equal(fake.calls.length, 1);
  const markup = decodeURIComponent(fake.calls[0].slice(PREFIX.length));
  assert.match(markup, /fill="#00ff00"/);
  assert.doesNotMatch(markup, /fill="red"/);
});

test('textureRef and page options land on the ready resource', async () => {
  const { host, registry } = setup(SIMPLE);
  const svg = host.firstChild;
  const resource = await registry.ensure(svg, { textureRef: 3, page: 3 });
  assert.equal(resource.textureRef, 3);
  assert.equal(resource.page, 3);
  assert.equal(registry.resourceMap.get(resource.src).textureRef, 3);
  const plain = await registry.ensure(svg, { dpr: 2 });
  assert.equal('textureRef' in plain, false);
  assert.equal('page' in plain, false);
});

test('registry accepts a subtree root and still tracks containment', async () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = SIMPLE;
  doc.body.appendChild(host);
  const fake = fakeDecoder();
  const registry = createSvgResourceRegistry({ doc: host, decodeImage: fake.decodeImage });
  const svg = host.firstChild;
  assert.equal(registry.size(), 1);
  const resource = await registry.ensure(svg);
  assert.equal(resource.width, 24);
  svg.firstChild.setAttribute('fill', 'purple');
  doc.flushDirtyBatch();
  assert.equal(registry.get(svg).status, 'pending');
  assert.equal(registry.get(svg).version, 2);
  const fresh = await registry.ensure(svg);
  assert.equal(fake.calls.length, 2);
  assert.equal(fresh.src, registry.get(svg).key);
});

test('ensure on the root svg itself works when the registered root is the svg', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  doc.body.appendChild(svg);
  const fake = fakeDecoder();
  const registry = createSvgResourceRegistry({ doc: svg, decodeImage: fake.decodeImage });
  assert.equal(registry.size(), 1);
  const resource = await registry.ensure(svg);
  assert.equal(resource.width, 24);
  assert.equal(fake.calls.length, 1);
});

test('fake plain-object document without dirty support still scans and refreshes', async () => {
  const svgNode = {
    nodeType: 1,
    tagName: 'svg',
    _tagLower: 'svg',
    _svgNamespace: true,
    _attrs: new Map([['viewBox', '0 0 24 24']]),
    childNodes: [{
      nodeType: 1,
      tagName: 'path',
      _tagLower: 'path',
      _attrs: new Map([['d', 'M0 0']]),
      childNodes: [],
      parentNode: null,
    }],
    parentNode: null,
    getAttribute(name) { return this._attrs.get(name) ?? null; },
  };
  svgNode.childNodes[0].parentNode = svgNode;
  const fakeDoc = {
    nodeType: 9,
    childNodes: [svgNode],
    documentElement: { nodeType: 1, childNodes: [svgNode], parentNode: null },
  };
  svgNode.parentNode = fakeDoc.documentElement;
  const fake = fakeDecoder();
  const registry = createSvgResourceRegistry({ doc: fakeDoc, decodeImage: fake.decodeImage });
  assert.equal(registry.size(), 1);
  const entry = registry.get(svgNode);
  assert.equal(entry.width, 24);
  const resource = await registry.ensure(svgNode);
  assert.equal(resource.width, 24);
  assert.equal(fake.calls.length, 1);
  registry.dispose();
});

function makeFakeSvg(extra = {}) {
  return {
    nodeType: 1,
    tagName: 'svg',
    _tagLower: 'svg',
    _svgNamespace: true,
    _attrs: new Map([['viewBox', '0 0 24 24']]),
    childNodes: [],
    parentNode: null,
    getAttribute(name) { return this._attrs.get(name) ?? null; },
    ...extra,
  };
}

function makeFakeRegistry(svgs, options = {}) {
  const root = {
    nodeType: 1,
    tagName: 'div',
    _tagLower: 'div',
    childNodes: svgs,
    parentNode: null,
  };
  for (const svg of svgs) svg.parentNode = root;
  const fakeDoc = {
    nodeType: 9,
    childNodes: [root],
    documentElement: root,
    parentNode: null,
  };
  root.parentNode = fakeDoc;
  const fake = fakeDecoder();
  const registry = createSvgResourceRegistry({
    doc: fakeDoc,
    decodeImage: fake.decodeImage,
    ...options,
  });
  return { registry, fake, fakeDoc, root };
}

test('regression P1-1: dirty batch inside nested svg invalidates outer svg ancestors too', async () => {
  const { doc, host, registry, fake } = setup(
    '<svg width="24" height="24"><path fill="red"/><svg width="8" height="8"><rect width="1" height="1"/></svg></svg>',
  );
  const outer = host.firstChild;
  const inner = outer.childNodes[1];
  const outerResource = await registry.ensure(outer);
  const innerResource = await registry.ensure(inner);
  assert.equal(registry.resourceMap.size, 2);
  assert.equal(registry.get(outer).status, 'ready');
  assert.equal(registry.get(inner).status, 'ready');
  assert.equal(fake.calls.length, 2);
  inner.firstChild.setAttribute('fill', 'blue');
  doc.flushDirtyBatch();
  assert.equal(fake.calls.length, 2);
  assert.equal(registry.get(inner).version, 2);
  assert.equal(registry.get(inner).status, 'pending');
  assert.equal(registry.get(outer).version, 2);
  assert.equal(registry.get(outer).status, 'pending');
  assert.equal(registry.resourceMap.size, 0);
  assert.equal(registry.resourceMap.has(outerResource.src), false);
  assert.equal(registry.resourceMap.has(innerResource.src), false);
  const fresh = await registry.ensure(outer);
  assert.equal(fresh.src, registry.get(outer).key);
  const markup = decodeURIComponent(fake.calls[2].slice(PREFIX.length));
  assert.match(markup, /<path[^>]*fill="red"/);
  assert.match(markup, /<rect[^>]*fill="blue"/);
});

test('regression P1-1: dirty batch under group-nested svg invalidates every registered svg ancestor', async () => {
  const { doc, host, registry } = setup(
    '<svg viewBox="0 0 24 24"><g><svg viewBox="0 0 8 8"><rect width="1" height="1"/></svg></g></svg>',
  );
  const outer = host.firstChild;
  const inner = outer.firstChild.firstChild;
  const rect = inner.firstChild;
  await registry.ensure(inner);
  await registry.ensure(outer);
  assert.equal(registry.resourceMap.size, 2);
  rect.setAttribute('width', '4');
  doc.flushDirtyBatch();
  assert.equal(registry.get(inner).version, 2);
  assert.equal(registry.get(outer).version, 2);
  assert.equal(registry.get(outer).status, 'pending');
  assert.equal(registry.get(inner).status, 'pending');
  assert.equal(registry.resourceMap.size, 0);
});

test('regression P1-2: duplicate nodeId values never merge distinct svg nodes into one key', async () => {
  const s1 = makeFakeSvg({ nodeId: 7 });
  const s2 = makeFakeSvg({ nodeId: 7 });
  const { registry, fake } = makeFakeRegistry([s1, s2]);
  assert.equal(registry.size(), 2);
  const e1 = registry.get(s1);
  const e2 = registry.get(s2);
  assert.ok(e1 && e2);
  assert.notEqual(e1, e2);
  assert.notEqual(e1.key, e2.key);
  assert.equal(e1.node, s1);
  assert.equal(e2.node, s2);
  const [r1, r2] = await Promise.all([registry.ensure(s1), registry.ensure(s2)]);
  assert.equal(r1.src, e1.key);
  assert.equal(r2.src, e2.key);
  assert.equal(registry.get(s1).status, 'ready');
  assert.equal(registry.get(s2).status, 'ready');
  assert.equal(registry.resourceMap.size, 2);
  assert.equal(registry.resourceMap.get(e1.key), r1);
  assert.equal(registry.resourceMap.get(e2.key), r2);
  assert.equal(fake.calls.length >= 1, true);
});

test('regression P1-2: nodeId tokens cannot collide with the identity counter', async () => {
  const plain = makeFakeSvg();
  const numbered = makeFakeSvg({ nodeId: 1 });
  const idOnly = makeFakeSvg({ id: 1 });
  const { registry } = makeFakeRegistry([plain, numbered, idOnly]);
  assert.equal(registry.size(), 3);
  const keys = [plain, numbered, idOnly].map((node) => registry.get(node).key);
  assert.equal(new Set(keys).size, 3);
  const settled = await Promise.allSettled([
    registry.ensure(plain),
    registry.ensure(numbered),
    registry.ensure(idOnly),
  ]);
  assert.deepEqual(settled.map((item) => item.status), ['fulfilled', 'fulfilled', 'fulfilled']);
  assert.equal(registry.resourceMap.size, 3);
});

test('regression P1-3: capped-out svg leaves no phantom state and registers once capacity frees', async () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 8 8"><rect width="1" height="1"/></svg>'
    + '<svg viewBox="0 0 6 6"><rect width="1" height="1"/></svg>';
  doc.body.appendChild(host);
  const fake = fakeDecoder();
  const registry = createSvgResourceRegistry({
    doc,
    decodeImage: fake.decodeImage,
    maxEntries: 1,
  });
  doc.flushDirtyBatch({ notify: false });
  const [a, b] = host.childNodes;
  assert.equal(registry.size(), 1);
  assert.equal(registry.has(a), true);
  assert.equal(registry.has(b), false);
  assert.equal(registry.lastErrors.length, 1);
  assert.equal(registry.lastErrors[0].node, b);
  assert.equal(registry.lastErrors[0].error.code, 'CAP_EXCEEDED');

  a.remove();
  doc.flushDirtyBatch({ notify: false });
  const summary = registry.refresh();
  assert.equal(summary.removed, 1);
  assert.equal(summary.added, 1);
  assert.equal(summary.changed, 0);
  assert.equal(summary.unchanged, 0);
  assert.equal(summary.errors.length, 0);
  assert.equal(registry.size(), 1);
  assert.equal(registry.has(b), true);
  assert.equal(registry.get(b).status, 'pending');
  assert.equal(registry.lastErrors.length, 0);

  const resource = await registry.ensure(b);
  assert.equal(resource.width, 6);
  assert.equal(registry.get(b).status, 'ready');
  const again = registry.scan();
  assert.equal(again.unchanged, 1);
  assert.equal(again.errors.length, 0);
});

test('regression P1-3: dirty-batch registration does not evict ready entries and reports CAP_EXCEEDED', async () => {
  const { doc, host, registry } = setup(SIMPLE, { registryOptions: { maxEntries: 1 } });
  const existing = host.firstChild;
  const existingResource = await registry.ensure(existing);
  assert.equal(registry.get(existing).status, 'ready');
  const other = doc.createElement('div');
  doc.body.appendChild(other);
  doc.flushDirtyBatch({ notify: false });
  const holder = doc.createElement('div');
  holder.innerHTML = '<svg viewBox="0 0 5 5"><rect width="1" height="1"/></svg>';
  const incoming = holder.firstChild;
  other.appendChild(holder);
  doc.flushDirtyBatch();
  assert.equal(registry.get(existing).status, 'ready');
  assert.equal(registry.resourceMap.get(existingResource.src), existingResource);
  assert.equal(registry.resourceMap.size, 1);
  assert.equal(registry.get(incoming), undefined);
  assert.equal(registry.size(), 1);
  assert.equal(registry.lastErrors.length, 1);
  assert.equal(registry.lastErrors[0].node, incoming);
  assert.equal(registry.lastErrors[0].error.code, 'CAP_EXCEEDED');

  existing.remove();
  doc.flushDirtyBatch();
  assert.equal(registry.get(existing), undefined);
  assert.equal(registry.size(), 0);
  const summary = registry.scan();
  assert.equal(summary.added, 1);
  assert.equal(registry.has(incoming), true);
});

test('regression P2-1: kernel StyleRecord colors drive key color and baked markup', async () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg class="icon" viewBox="0 0 24 24"><path d="M0 0" fill="currentColor"/></svg>';
  doc.body.appendChild(host);
  const svg = host.firstChild;
  const h = createKernelTestHarness([{ selector: '.icon', declarations: { color: 'rgb(10, 20, 30)' } }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const fake = fakeDecoder();
    const registry = createSvgResourceRegistry({
      doc,
      decodeImage: fake.decodeImage,
      resolveStyle: h.kernel,
    });
    const entry = registry.get(svg);
    assert.equal(entry.color, 'rgb(10, 20, 30)');
    assert.match(entry.key, /\|rgb\(10%2C%2020%2C%2030\)\|v1$/);
    const resource = await registry.ensure(svg);
    assert.equal(resource.src, entry.key);
    const markup = decodeURIComponent(fake.calls[0].slice(PREFIX.length));
    assert.match(markup, /<svg[^>]*color="rgb\(10, 20, 30\)"/);
    assert.match(markup, /<path[^>]*fill="rgb\(10, 20, 30\)"/);

    const record = h.kernel.resolveNode(svg);
    const fake2 = fakeDecoder();
    const registry2 = createSvgResourceRegistry({
      doc,
      decodeImage: fake2.decodeImage,
      resolveStyle: new Map([[svg, record]]),
    });
    const entry2 = registry2.get(svg);
    assert.equal(entry2.color, 'rgb(10, 20, 30)');
    assert.match(entry2.key, /\|rgb\(10%2C%2020%2C%2030\)\|v1$/);
    await registry2.ensure(svg);
    const markup2 = decodeURIComponent(fake2.calls[0].slice(PREFIX.length));
    assert.match(markup2, /<svg[^>]*color="rgb\(10, 20, 30\)"/);
  } finally {
    h.dispose();
  }
});

test('regression P2-1: explicit color option overrides authored root color in key and markup', async () => {
  const { host, registry, fake } = setup(
    '<svg viewBox="0 0 24 24" color="blue" style="color: blue"><path d="M0 0" fill="currentColor"/></svg>',
  );
  const svg = host.firstChild;
  const defaultEntry = registry.get(svg);
  assert.equal(defaultEntry.color, 'blue');
  assert.match(defaultEntry.key, /\|blue\|v1$/);
  const defaultResource = await registry.ensure(svg);
  const defaultMarkup = decodeURIComponent(fake.calls[0].slice(PREFIX.length));
  assert.match(defaultMarkup, /color="blue"/);
  assert.match(defaultMarkup, /fill="blue"/);

  const overrideResource = await registry.ensure(svg, { color: '#ff0000' });
  assert.notEqual(overrideResource.src, defaultResource.src);
  const overrideEntry = registry.get(svg, { color: '#ff0000' });
  assert.equal(overrideEntry.color, '#ff0000');
  assert.match(overrideEntry.key, /\|%23ff0000\|v1$/);
  const overrideMarkup = decodeURIComponent(fake.calls[1].slice(PREFIX.length));
  assert.match(overrideMarkup, /<svg[^>]*color="#ff0000"/);
  assert.match(overrideMarkup, /<path[^>]*fill="#ff0000"/);
  assert.doesNotMatch(overrideMarkup, /blue/);
  assert.equal(registry.get(svg).status, 'ready');
  assert.equal(registry.resourceMap.size, 2);
  assert.equal(registry.resourceMap.get(defaultResource.src), defaultResource);
  assert.equal(registry.resourceMap.get(overrideResource.src), overrideResource);
});

test('regression P2-2: refresh detects resolveStyle-only mutations and drops stale resources', async () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>';
  doc.body.appendChild(host);
  const svg = host.firstChild;
  const path = svg.firstChild;
  let currentFill = '#00ff00';
  const fake = fakeDecoder();
  const registry = createSvgResourceRegistry({
    doc,
    decodeImage: fake.decodeImage,
    resolveStyle: (node) => (node === path ? { fill: currentFill } : null),
  });
  doc.flushDirtyBatch({ notify: false });
  const first = await registry.ensure(svg);
  assert.match(decodeURIComponent(fake.calls[0].slice(PREFIX.length)), /fill="#00ff00"/);
  currentFill = '#0000ff';
  const summary = registry.refresh();
  assert.equal(summary.changed, 1);
  assert.equal(registry.get(svg).version, 2);
  assert.equal(registry.get(svg).status, 'pending');
  assert.equal(registry.resourceMap.has(first.src), false);
  const second = await registry.ensure(svg);
  assert.notEqual(second.src, first.src);
  assert.match(decodeURIComponent(fake.calls[1].slice(PREFIX.length)), /fill="#0000ff"/);
});

test('regression P2-2: refresh detects silent mutations deeper than 64 levels', async () => {
  const depth = 70;
  const html = '<svg viewBox="0 0 24 24">' + '<g>'.repeat(depth)
    + '<rect width="1" height="1"/>' + '</g>'.repeat(depth) + '</svg>';
  const { doc, host, registry, fake } = setup(html);
  const svg = host.firstChild;
  let node = svg;
  for (let i = 0; i < depth; i += 1) node = node.firstChild;
  const rect = node.firstChild;
  assert.equal(rect.tagName, 'rect');
  const first = await registry.ensure(svg);
  rect.setAttribute('width', '5');
  doc.flushDirtyBatch({ notify: false });
  const summary = registry.refresh();
  assert.equal(summary.changed, 1);
  assert.equal(summary.unchanged, 0);
  assert.equal(registry.get(svg).version, 2);
  assert.equal(registry.resourceMap.has(first.src), false);
  const second = await registry.ensure(svg);
  assert.notEqual(second.src, first.src);
  const markup = decodeURIComponent(fake.calls[1].slice(PREFIX.length));
  assert.match(markup, /<rect[^>]*width="5"/);
});

test('regression P2-2: a detached registered svg fails closed with NOT_IN_DOCUMENT before dirty flush', async () => {
  const { doc, host, registry, fake } = setup(SIMPLE);
  const svg = host.firstChild;
  const ready = await registry.ensure(svg);
  assert.equal(registry.get(svg).status, 'ready');
  svg.remove();
  await assert.rejects(registry.ensure(svg), (err) => {
    assert.ok(err instanceof SvgRegistryError);
    assert.equal(err.code, 'NOT_IN_DOCUMENT');
    return true;
  });
  await assert.rejects(registry.ensure(svg, { dpr: 2 }), (err) => err.code === 'NOT_IN_DOCUMENT');
  assert.equal(fake.calls.length, 1);
  assert.equal(registry.resourceMap.size, 1);
  assert.equal(registry.resourceMap.get(ready.src), ready);
  assert.equal(registry.get(svg, { dpr: 2 }), undefined);
  doc.flushDirtyBatch();
  assert.equal(registry.get(svg), undefined);
  assert.equal(registry.size(), 0);
  assert.equal(registry.resourceMap.size, 0);
});

test('evicting a settled variant does not stale an in-flight sibling variant on the same node', async () => {
  const gate = deferred();
  const { host, registry } = setup(
    '<svg viewBox="0 0 10 10"><rect width="1" height="1"/></svg>'
    + '<svg viewBox="0 0 12 12"><rect width="1" height="1"/></svg>',
    {
      registryOptions: { maxEntries: 3 },
      behavior: async (src, count, request) => {
        if (request.dpr === 2) await gate.promise;
        return { image: `img${request.dpr}`, width: request.width, height: request.height };
      },
    },
  );
  const [a, b] = host.childNodes;
  await registry.ensure(a);
  await registry.ensure(b);
  await registry.ensure(a);
  const inFlight = registry.ensure(b, { dpr: 2 });
  await Promise.resolve();
  const evicting = registry.ensure(b, { dpr: 3 });
  gate.resolve();
  const [r2, r3] = await Promise.all([inFlight, evicting]);
  assert.match(r2.src, /:12x12@2\|.*\|v1$/);
  assert.match(r3.src, /:12x12@3\|.*\|v1$/);
  assert.equal(registry.get(b, { dpr: 2 }).status, 'ready');
  assert.equal(registry.get(b, { dpr: 3 }).status, 'ready');
  assert.equal(registry.size(), 3);
});
