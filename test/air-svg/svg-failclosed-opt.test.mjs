import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as query from '../../src/air-svg/svg-query.mjs';
import * as packer from '../../src/air-svg/svg1-packer.mjs';
import * as registryMod from '../../src/air-svg/registry.mjs';
import { packSvg1, SVG1_MAGIC } from '../../src/air-svg/svg1-packer.mjs';
import { createSvgResourceRegistry, SvgRegistryError } from '../../src/air-svg/registry.mjs';
import './helpers.mjs';

const BASE_SHA = '9e1954575bb3ee67a2e12cdb690132455c01de2e';

const SRC_FILES = [
  'src/air-svg/svg-query.mjs',
  'src/air-svg/registry.mjs',
  'src/air-svg/svg1-packer.mjs',
];

function readSrc(rel) {
  return readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
}

function makeEl(tag, attrs = {}, children = []) {
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    _tagLower: tag,
    _attrs: new Map(Object.entries(attrs)),
    childNodes: children,
    parentNode: null,
    style: {},
  };
  for (const c of children) c.parentNode = node;
  return node;
}

test('M1146 source hygiene (LF, no node:/eval/TextEncoder) and exported arity contract', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);

  for (const rel of SRC_FILES) {
    const cur = readSrc(rel);
    assert.equal(cur.includes('\r'), false, `${rel} LF only`);
    assert.equal(/from\s*['"]node:/.test(cur), false, `${rel} no node: imports`);
    assert.equal(/eval\s*\(|new\s+Function\b/.test(cur), false, `${rel} no dynamic code`);
    assert.equal(/new\s+TextEncoder|new\s+TextDecoder/.test(cur), false, `${rel} no TextEncoder/TextDecoder`);
  }

  for (const fn of Object.values(query)) {
    if (typeof fn === 'function') assert.ok(fn.length >= 0, 'query export callable');
  }
  assert.deepEqual(Object.keys(registryMod).sort(), ['SvgRegistryError', 'SvgRasterError', 'createSvgResourceRegistry'].sort());
  assert.equal(registryMod.createSvgResourceRegistry.length, 0);
  assert.equal(packer.packSvg1.length, 1);
  assert.equal(packer.normalizeDimOption.length, 2);
  assert.equal(packer.encodeUtf8.length, 1);
  assert.equal(packer.decodeUtf8Strict.length, 1);
  assert.equal(query.safeGet.length, 2);
  assert.equal(query.tagLowerOf.length, 1);
  assert.equal(query.attrEntries.length, 1);
  assert.equal(query.attrValueFor.length, 2);
  assert.equal(query.collectInlineDecls.length, 1);
  assert.equal(query.parseViewBox.length, 1);
  assert.equal(query.escapeText.length, 1);
});

test('M1146 behavior: safeGet, tagLowerOf, childrenOf, attrValueFor and viewBox queries lock concrete outputs and boundary semantics', () => {
  assert.equal(query.safeGet(null, 'x'), undefined);
  assert.equal(query.safeGet(undefined, 'x'), undefined);
  assert.equal(query.safeGet({ x: 0 }, 'x'), 0);
  assert.equal(query.safeGet({ x: '' }, 'x'), '');
  assert.equal(query.safeGet({ get x() { return 42; } }, 'x'), 42);

  assert.equal(query.tagLowerOf(makeEl('linearGradient')), 'lineargradient');
  assert.equal(query.tagLowerOf({ tagName: 'FeGaussianBlur' }), 'fegaussianblur');
  assert.equal(query.tagLowerOf(null), '');
  assert.deepEqual(query.resolveElementTag(makeEl('linearGradient')), { lower: 'lineargradient', tag: 'linearGradient' });
  assert.equal(query.resolveElementTag(makeEl('script')), null);

  const kids = [makeEl('rect'), makeEl('circle')];
  const parent = makeEl('svg', {}, kids);
  const copied = query.childrenOf(parent);
  assert.deepEqual(copied, kids);
  assert.notEqual(copied, kids, 'childrenOf returns a defensive slice');
  assert.deepEqual(query.childrenOf({ childNodes: 'not-array' }), []);
  assert.deepEqual(query.childrenOf(null), []);

  assert.equal(query.attrValueFor({ getAttribute: () => 12 }, 'width'), '12');
  assert.equal(query.attrValueFor({ getAttribute: () => null, _attrs: new Map([['Width', '7']]) }, 'width'), '7');
  assert.equal(query.attrValueFor({ _attrs: new Map([['viewBox', '0 0 4 4']]) }, 'viewbox'), '0 0 4 4');
  assert.equal(query.attrValueFor({}, 'missing'), null);

  assert.deepEqual(query.parseViewBox('0 0 24 12'), { minX: 0, minY: 0, width: 24, height: 12 });
  assert.deepEqual(query.parseViewBox(' -1.5, -2.5, 10, 20 '), { minX: -1.5, minY: -2.5, width: 10, height: 20 });
  assert.equal(query.parseViewBox('0 0 0 5'), null);
  assert.equal(query.parseViewBox('0 0 -4 5'), null);
  assert.equal(query.parseViewBox('1 2 3'), null);
  assert.equal(query.escapeText('a<b & c>d'), 'a&lt;b &amp; c&gt;d');

  const cb = (err) => err.code === 'SVG_QUERY_PROPERTY_READ_FAILED' && err.cause instanceof Error;
  assert.throws(() => query.safeGet({ get bad() { throw new Error('trap'); } }, 'bad'), cb);
});

test('M1146 svg-query fail-closed: hostile attribute/style/tag getters throw typed errors with cause (no fallback channel)', () => {
  const rootCause = new Error('hostile-getter-boom');

  const hostileAttrs = makeEl('svg', { viewBox: '0 0 24 24' });
  Object.defineProperty(hostileAttrs, '_attrs', { get() { throw rootCause; } });
  hostileAttrs.attributes = new Map([['viewBox', '0 0 24 24']]);
  assert.throws(
    () => query.attrEntries(hostileAttrs),
    (err) => {
      assert.equal(err instanceof Error, true);
      assert.equal(err.name, 'SvgQueryError');
      assert.equal(err.code, 'SVG_QUERY_ATTR_READ_FAILED');
      assert.equal(err.cause, rootCause);
      return true;
    },
  );

  const hostileGetAttr = makeEl('svg');
  Object.defineProperty(hostileGetAttr, 'getAttribute', { get() { throw rootCause; } });
  assert.throws(
    () => query.attrValueFor(hostileGetAttr, 'width'),
    (err) => err.code === 'SVG_QUERY_ATTR_READ_FAILED' && err.cause === rootCause,
  );

  const hostileStyle = makeEl('path', { fill: 'red' });
  Object.defineProperty(hostileStyle, 'style', { get() { throw rootCause; } });
  assert.throws(
    () => query.collectInlineDecls(hostileStyle),
    (err) => err.code === 'SVG_QUERY_STYLE_READ_FAILED' && err.cause === rootCause,
  );

  const hostileTag = makeEl('svg');
  Object.defineProperty(hostileTag, '_tagLower', { get() { throw rootCause; } });
  assert.throws(() => query.tagLowerOf(hostileTag), (err) => err.code === 'SVG_QUERY_TAG_READ_FAILED' && err.cause === rootCause);
  assert.throws(() => query.resolveElementTag(hostileTag), (err) => err.code === 'SVG_QUERY_TAG_READ_FAILED');

  const hostileKids = makeEl('svg');
  Object.defineProperty(hostileKids, 'childNodes', { get() { throw rootCause; } });
  assert.throws(() => query.childrenOf(hostileKids), (err) => err.code === 'SVG_QUERY_CHILDREN_READ_FAILED');

  assert.throws(
    () => query.safeGet({ get x() { throw rootCause; } }, 'x'),
    (err) => err.code === 'SVG_QUERY_PROPERTY_READ_FAILED' && err.cause === rootCause,
  );

  assert.throws(
    () => query.svgViewportTransform({ get getAttribute() { throw rootCause; } }, 10, 10),
    (err) => err.code === 'SVG_QUERY_ATTR_READ_FAILED',
  );

  const throwingResolver = () => { throw rootCause; };
  assert.throws(
    () => query.resolveStyleFor(makeEl('path'), throwingResolver),
    (err) => err.code === 'SVG_QUERY_RESOLVER_FAILED' && err.cause === rootCause,
  );
  assert.throws(
    () => query.resolvedStyleSignature(makeEl('path'), throwingResolver),
    (err) => err.code === 'SVG_QUERY_RESOLVER_FAILED' && err.cause === rootCause,
  );
});

test('M1146 packSvg1 fail-closed and deterministic try/finally cleanup: ancestors set never leaks on throw', () => {
  const root = makeEl('svg', { viewBox: '0 0 10 10' }, [makeEl('rect', { width: '4', height: '4' })]);
  const baselineWords = packSvg1(root);
  assert.equal(baselineWords[0], SVG1_MAGIC);

  const boom = new Error('child attr boom');
  const badChild = root.childNodes[0];
  const savedDesc = Object.getOwnPropertyDescriptor(badChild, '_attrs');
  Object.defineProperty(badChild, '_attrs', {
    configurable: true,
    get() { throw boom; },
  });

  let firstError = null;
  try {
    packSvg1(root);
    assert.fail('packSvg1 must fail closed on hostile child getter');
  } catch (err) {
    firstError = err;
  } finally {
    Object.defineProperty(badChild, '_attrs', savedDesc);
  }
  assert.ok(firstError instanceof Error);
  assert.notEqual(firstError.name, 'AssertionError', 'must throw a domain error, not assertion failure');
  assert.equal(firstError.cause, boom);

  // Restore the attribute map and immediately repack the exact same tree
  // instance. Any leaked ancestor tracking or partial-state mutation from the
  // failed pass would corrupt this clean pass.
  const afterWords = packSvg1(root);
  assert.deepEqual(Array.from(afterWords), Array.from(baselineWords));
});

test('M1146 registry fail-closed and cleanup verification: unsubscribe reset before off() throw; failed ensure clears entry.promise', async () => {
  let offCalls = 0;
  const offBoom = new Error('unsubscribe-off-boom');
  const root = {
    nodeType: 9,
    childNodes: [],
    onDirtyBatch(cb) {
      assert.equal(typeof cb, 'function');
      return () => {
        offCalls += 1;
        throw offBoom;
      };
    },
  };
  const registry = createSvgResourceRegistry({
    doc: root,
    decodeImage: async () => ({ image: 'img', width: 10, height: 10 }),
  });
  assert.equal(registry.disposed, false);
  assert.throws(() => registry.dispose(), (err) => err === offBoom);
  assert.equal(registry.disposed, true, 'disposed flag cleaned before unsubscribe throw');
  registry.dispose();
  assert.equal(offCalls, 1, 'unsubscribe handle cleared so failed off() is never retried');

  const decodeBoom = new Error('decode-boom');
  const doc = {
    nodeType: 1,
    tagName: 'DIV',
    childNodes: [],
  };
  const svg = makeEl('svg', { viewBox: '0 0 10 10' }, []);
  svg.parentNode = doc;
  doc.childNodes.push(svg);
  let attempts = 0;
  const reg2 = createSvgResourceRegistry({
    doc,
    decodeImage: async () => {
      attempts += 1;
      if (attempts === 1) throw decodeBoom;
      return { image: 'ok', width: 10, height: 10 };
    },
  });
  try {
    const entry = reg2.get(svg);
    await assert.rejects(reg2.ensure(svg), (err) => {
      assert.ok(err instanceof SvgRegistryError || (err && typeof err.code === 'string'));
      assert.equal(err.code, 'DECODE_FAILED');
      return true;
    });
    assert.equal(entry.promise, null, 'entry.promise cleared in finally after decode failure');
    assert.equal(entry.status, 'error');
    assert.equal(reg2.resourceMap.has(entry.key), false);
    const res = await reg2.ensure(svg);
    assert.equal(res.image, 'ok');
    assert.equal(entry.status, 'ready');
  } finally {
    reg2.dispose();
  }
});
