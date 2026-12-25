// M320 R2 regressions: pairing-preserving raw style memo keys, private
// canonical style objects, own-property strict bundle sniff with canonical
// reconstruction. Every case compares against the canonical/base semantics.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_STATUS_OK,
  createAuditKernelSessionSync,
} from '../../kernel/session.mjs';
import {
  encodeStyleRecord,
  encodeTextBundle,
  isAlreadyNormalizedBundleForMount,
  normalizeStyle,
  normalizeTextBundle,
  textBundleContentKey,
} from '../../src/lk2/frame.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(TEST_DIR, '..', '..', 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

async function freshSession() {
  const instance = await WebAssembly.instantiate(readFileSync(WASM_PATH));
  return createAuditKernelSessionSync(instance.instance.exports);
}

function rectOf(res, key) {
  const idx = res.boxesSoA.nodeKeys.indexOf(key);
  assert.ok(idx >= 0, `missing box for ${key}`);
  return [res.boxesSoA.x[idx], res.boxesSoA.y[idx], res.boxesSoA.w[idx], res.boxesSoA.h[idx]];
}

test('M320-R2: raw style memo preserves key/value pairing (swapped values never collide)', async () => {
  const session = await freshSession();
  try {
    const pairs = [
      [{ fontSize: 14, lineHeight: 20 }, { fontSize: 20, lineHeight: 14 }],
      [{ fontFamily: 'Arial', fontWeight: '700' }, { fontFamily: '700', fontWeight: 'Arial' }],
      [{ left: '10px', top: '20px' }, { left: '20px', top: '10px' }],
    ];
    const seenIds = new Set();
    let leftTopId = null;
    for (const [a, b] of pairs) {
      const ra = session._registerStyle(a);
      const rb = session._registerStyle(b);
      if (a.left === '10px' && a.top === '20px') leftTopId = ra.id;
      assert.notEqual(rb.id, ra.id, `swapped-value style collided: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
      assert.deepEqual(ra.style, normalizeStyle(a));
      assert.deepEqual(rb.style, normalizeStyle(b));
      assert.deepEqual(Array.from(encodeStyleRecord(ra.style)), Array.from(encodeStyleRecord(normalizeStyle(a))));
      assert.deepEqual(Array.from(encodeStyleRecord(rb.style)), Array.from(encodeStyleRecord(normalizeStyle(b))));
      assert.deepEqual(Array.from(session._styleRecordBytes(ra.id)), Array.from(encodeStyleRecord(normalizeStyle(a))));
      assert.deepEqual(Array.from(session._styleRecordBytes(rb.id)), Array.from(encodeStyleRecord(normalizeStyle(b))));
      seenIds.add(ra.id);
      seenIds.add(rb.id);
    }
    assert.equal(seenIds.size, pairs.length * 2, 'every swapped style pair must get its own id');
    // exact same content still memo-hits after the collision-prone pairs (key order irrelevant)
    const again = session._registerStyle({ top: '20px', left: '10px' });
    assert.equal(again.id, leftTopId);
    assert.deepEqual(again.style, { left: '10px', top: '20px' });
  } finally {
    session.disposeAll();
  }
});

test('M320-R2: near-miss styles get distinct ids and base-identical records', async () => {
  const session = await freshSession();
  try {
    const base = { width: '10px', fontSize: '14px', fontWeight: '400', letterSpacing: '0px' };
    const rBase = session._registerStyle({ ...base });
    const nearMisses = [
      { ...base, letterSpacing: '0.1px' },
      { ...base, fontWeight: '401' },
      { ...base, width: '10.0px' },
      { ...base, fontSize: '14' },
      { ...base, extra: 'x' },
      { width: '10px' },
    ];
    const ids = new Set([rBase.id]);
    for (const nm of nearMisses) {
      const r = session._registerStyle(nm);
      assert.equal(ids.has(r.id), false, `near-miss got an existing style id: ${JSON.stringify(nm)}`);
      assert.deepEqual(r.style, normalizeStyle(nm));
      assert.deepEqual(Array.from(session._styleRecordBytes(r.id)), Array.from(encodeStyleRecord(normalizeStyle(nm))));
      ids.add(r.id);
    }
    assert.equal(ids.size, nearMisses.length + 1);
    // equivalent content (undefined field dropped, key order) still reuses the id
    assert.equal(session._registerStyle({ ...base, fontStyle: undefined }).id, rBase.id);
    const reordered = {};
    for (const k of Object.keys(base).reverse()) reordered[k] = base[k];
    assert.equal(session._registerStyle(reordered).id, rBase.id);
  } finally {
    session.disposeAll();
  }
});

test('M320-R2: swapped-value styles mount with distinct styleIds and base rects', async () => {
  const styleA = { position: 'absolute', width: '100px', height: '50px', left: '10px', top: '20px' };
  const styleB = { position: 'absolute', width: '50px', height: '100px', left: '20px', top: '10px' };
  const descriptor = {
    viewport: { width: 400, height: 300, dpr: 1 },
    nodes: [
      { key: 'root', tag: 'div', style: { width: '400px', height: '300px' } },
      { key: 'a', parentKey: 'root', tag: 'div', style: styleA },
      { key: 'b', parentKey: 'root', tag: 'div', style: styleB },
    ],
  };
  const session = await freshSession();
  try {
    const res = session.mountTree('t', descriptor);
    assert.equal(res.status, AUDIT_STATUS_OK);
    const rec = session._trees.get('t');
    const idA = rec.nodes.get('a').styleId;
    const idB = rec.nodes.get('b').styleId;
    assert.notEqual(idA, idB, 'swapped-value styles must not share a styleId');
    assert.deepEqual(session._stylesById.get(idA), normalizeStyle(styleA));
    assert.deepEqual(session._stylesById.get(idB), normalizeStyle(styleB));
    assert.deepEqual(rectOf(res, 'a'), [10, 20, 100, 50]);
    assert.deepEqual(rectOf(res, 'b'), [20, 10, 50, 100]);
  } finally {
    session.disposeAll();
  }
});

test('M320-R2: memo-hit style returns a fresh copy and never caches caller objects', async () => {
  const session = await freshSession();
  try {
    const o1 = { color: 'red', width: '10px' };
    const r1 = session._registerStyle(o1);
    const o2 = { color: 'red', width: '10px' };
    const r2 = session._registerStyle(o2);
    assert.equal(r2.id, r1.id);
    assert.notEqual(r2.style, r1.style, 'each call must return a fresh style object');
    assert.notEqual(r2.style, session._stylesById.get(r1.id), 'returned style must not alias the registry object');
    assert.equal(session._styleObjectIds.has(o2), false, 'raw caller object must not enter the identity cache');

    // mutating the raw object after a memo hit must register its new content
    o2.width = '99px';
    const r3 = session._registerStyle(o2);
    assert.notEqual(r3.id, r1.id, 'mutated raw object must not reuse the stale style id');
    assert.deepEqual(r3.style, { color: 'red', width: '99px' });
    assert.deepEqual(session._stylesById.get(r1.id), { color: 'red', width: '10px' });
    assert.deepEqual(Array.from(session._styleRecordBytes(r3.id)), Array.from(encodeStyleRecord(normalizeStyle({ color: 'red', width: '99px' }))));

    // mutating a returned style must not corrupt the registry
    const live = session._stylesById.get(r1.id);
    const returned = session._registerStyle({ color: 'red', width: '10px' });
    returned.style.width = '777px';
    assert.deepEqual(session._stylesById.get(r1.id), live);
    assert.deepEqual(session._stylesById.get(r1.id), { color: 'red', width: '10px' });
    assert.deepEqual(Array.from(session._styleRecordBytes(r1.id)), Array.from(encodeStyleRecord(normalizeStyle({ color: 'red', width: '10px' }))));

    // identity fast path (session-owned normalized object) also returns a copy
    const fromRegistry = session._registerStyle(live);
    assert.equal(fromRegistry.id, r1.id);
    assert.equal(fromRegistry.isNew, false);
    assert.notEqual(fromRegistry.style, live);
    fromRegistry.style.width = '888px';
    assert.deepEqual(session._stylesById.get(r1.id), { color: 'red', width: '10px' });
  } finally {
    session.disposeAll();
  }
});

function expectedCanonical(bundle) {
  const inline = bundle.inline === null ? null : bundle.inline.map((e) => {
    if (e.kind === 'element') return { kind: 'element', nodeId: e.nodeId };
    return {
      kind: 'text',
      width: e.width,
      ascent: e.ascent,
      descent: e.descent,
      normalLineHeight: e.normalLineHeight,
      trimWidth: e.trimWidth,
      strutAscent: e.strutAscent,
      text: e.text,
      textOffset: e.textOffset,
      advances: e.advances === null ? null : Array.from(e.advances),
      lineAscent: e.lineAscent,
      lineBoxHeight: e.lineBoxHeight,
      advanceOnly: e.advanceOnly,
      naturalLineHeight: e.naturalLineHeight,
      firstLine: e.firstLine === undefined || e.firstLine === null ? null : {
        width: e.firstLine.width,
        ascent: e.firstLine.ascent,
        descent: e.firstLine.descent,
        normalLineHeight: e.firstLine.normalLineHeight,
        trimWidth: e.firstLine.trimWidth,
        strutAscent: e.firstLine.strutAscent,
        naturalLineHeight: e.firstLine.naturalLineHeight,
        lineAscent: e.firstLine.lineAscent,
        lineBoxHeight: e.firstLine.lineBoxHeight,
        advances: e.firstLine.advances === null ? null : Array.from(e.firstLine.advances),
      },
    };
  });
  const tm = bundle.textMetrics === null ? null : {
    width: bundle.textMetrics.width,
    ascent: bundle.textMetrics.ascent,
    descent: bundle.textMetrics.descent,
    normalLineHeight: bundle.textMetrics.normalLineHeight,
    xHeight: bundle.textMetrics.xHeight,
    strutAscent: bundle.textMetrics.strutAscent,
    lineAscent: bundle.textMetrics.lineAscent,
    lineBoxHeight: bundle.textMetrics.lineBoxHeight,
  };
  const fm = bundle.fontMetrics === null ? null : {
    ascent: bundle.fontMetrics.ascent,
    descent: bundle.fontMetrics.descent,
    strutAscent: bundle.fontMetrics.strutAscent,
    normalLineHeight: bundle.fontMetrics.normalLineHeight,
    lineAscent: bundle.fontMetrics.lineAscent,
    lineBoxHeight: bundle.fontMetrics.lineBoxHeight,
    primaryNormalLineHeight: bundle.fontMetrics.primaryNormalLineHeight,
    primaryLineAscent: bundle.fontMetrics.primaryLineAscent,
  };
  return { text: bundle.text, inline, textMetrics: tm, fontMetrics: fm, metricsRev: bundle.metricsRev };
}

test('M320-R2: bundle sniff ignores inherited fields and canonicalizes like base', () => {
  const syn = createSyntheticAdvanceTable({ fontSizePx: 20, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11 });
  const bundle = syn.textBundle('2:00', { fontSize: 20, lineHeight: 24 });
  assert.equal(isAlreadyNormalizedBundleForMount(bundle), true);

  // inherited top-level fields only (no own props) -> not sniffed, base default bundle
  const inherited = Object.create(bundle);
  assert.equal(isAlreadyNormalizedBundleForMount(inherited), false);
  const emptyNorm = normalizeTextBundle({});
  assert.deepEqual(normalizeTextBundle(inherited), emptyNorm);
  assert.deepEqual(Array.from(encodeTextBundle(inherited)), Array.from(encodeTextBundle({})));
  assert.equal(textBundleContentKey(normalizeTextBundle(inherited)), textBundleContentKey(emptyNorm));

  // own text + inherited metrics/inline -> canonical path uses own fields only
  const partial = Object.create(bundle);
  partial.text = 'x';
  assert.equal(isAlreadyNormalizedBundleForMount(partial), false);
  assert.deepEqual(normalizeTextBundle(partial), { text: 'x', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 });

  // inherited nested textMetrics fields
  const tmProto = Object.create(bundle.textMetrics);
  const withTmProto = { ...bundle, textMetrics: tmProto };
  assert.equal(isAlreadyNormalizedBundleForMount(withTmProto), false);
  const tmNorm = normalizeTextBundle(withTmProto);
  assert.deepEqual(tmNorm.textMetrics, {
    width: 0, ascent: 0, descent: 0, normalLineHeight: null, xHeight: 0, strutAscent: 0, lineAscent: 0, lineBoxHeight: 0,
  });
  assert.equal(tmNorm.text, bundle.text);
  assert.equal(tmNorm.metricsRev, bundle.metricsRev);

  // inherited inline entry fields
  const entryProto = Object.create(bundle.inline[0]);
  const withEntryProto = { ...bundle, inline: [entryProto] };
  assert.equal(isAlreadyNormalizedBundleForMount(withEntryProto), false);
  const entryNorm = normalizeTextBundle(withEntryProto);
  assert.equal(entryNorm.inline.length, 1);
  assert.deepEqual(entryNorm.inline[0], {
    kind: 'text',
    width: 0, ascent: 0, descent: 0, normalLineHeight: null, trimWidth: null, strutAscent: 0,
    text: null, textOffset: null, advances: null, lineAscent: 0, lineBoxHeight: 0,
    advanceOnly: false, naturalLineHeight: null, firstLine: null,
  });

  // inherited firstLine fields on an otherwise canonical entry
  const flProto = Object.create({ width: 9, ascent: 9, descent: 9, strutAscent: 9, lineAscent: 9, lineBoxHeight: 9, normalLineHeight: null, trimWidth: null, naturalLineHeight: null, advances: null });
  const firstLineProtoBundle = {
    ...bundle,
    inline: [{ ...bundle.inline[0], firstLine: flProto }],
  };
  assert.equal(isAlreadyNormalizedBundleForMount(firstLineProtoBundle), false);
  const flNorm = normalizeTextBundle(firstLineProtoBundle);
  assert.equal(flNorm.inline[0].firstLine.width, 0);
  assert.deepEqual(flNorm.inline[0].firstLine.advances, null);

  // array hole whose value lives on the prototype: base reads input[i], sniff rejects
  const holey = [];
  holey.length = 2;
  holey[0] = bundle.inline[0].advances[0];
  const protoArr = Object.create(Array.prototype);
  protoArr[1] = bundle.inline[0].advances[1];
  Object.setPrototypeOf(holey, protoArr);
  const holeyBundle = { ...bundle, inline: [{ ...bundle.inline[0], advances: holey }] };
  assert.equal(isAlreadyNormalizedBundleForMount(holeyBundle), false);
  const holeyNorm = normalizeTextBundle(holeyBundle);
  assert.deepEqual(holeyNorm.inline[0].advances, [bundle.inline[0].advances[0], bundle.inline[0].advances[1]]);
});

test('M320-R2: bundle fast path rebuilds canonical shape (null proto, custom proto, extra keys)', () => {
  const syn = createSyntheticAdvanceTable({ fontSizePx: 20, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11 });
  const bundle = syn.textBundle('2:00', { fontSize: 20, lineHeight: 24 });
  const expected = expectedCanonical(bundle);
  const expectedBytes = encodeTextBundle(bundle);

  // null-prototype object with canonical own fields
  const nullProto = Object.create(null);
  for (const key of Object.keys(bundle)) nullProto[key] = bundle[key];
  assert.equal(isAlreadyNormalizedBundleForMount(nullProto), true);
  const nullNorm = normalizeTextBundle(nullProto);
  assert.deepEqual(nullNorm, expected);
  assert.equal(Object.getPrototypeOf(nullNorm), Object.prototype);

  // custom class instance with canonical own fields
  class BundleLike {}
  const customProto = Object.assign(new BundleLike(), bundle);
  assert.equal(isAlreadyNormalizedBundleForMount(customProto), true);
  const customNorm = normalizeTextBundle(customProto);
  assert.deepEqual(customNorm, expected);

  // extra top-level and nested keys are stripped, input untouched, fresh identity
  const extra = {
    ...bundle,
    extraTop: 'stale',
    textMetrics: { ...bundle.textMetrics, extraMetric: 123 },
    fontMetrics: { ...bundle.fontMetrics, extraFont: 456 },
    inline: [{ ...bundle.inline[0], extraEntry: 'x' }],
  };
  const extraSnapshot = JSON.stringify(extra);
  assert.equal(isAlreadyNormalizedBundleForMount(extra), true);
  const extraNorm = normalizeTextBundle(extra);
  assert.notEqual(extraNorm, extra);
  assert.notEqual(extraNorm.inline, extra.inline);
  assert.notEqual(extraNorm.textMetrics, extra.textMetrics);
  assert.notEqual(extraNorm.fontMetrics, extra.fontMetrics);
  assert.notEqual(extraNorm.inline[0].advances, extra.inline[0].advances);
  assert.deepEqual(Object.keys(extraNorm), ['text', 'inline', 'textMetrics', 'fontMetrics', 'metricsRev']);
  assert.deepEqual(Object.keys(extraNorm.inline[0]), [
    'kind', 'width', 'ascent', 'descent', 'normalLineHeight', 'trimWidth', 'strutAscent',
    'text', 'textOffset', 'advances', 'lineAscent', 'lineBoxHeight', 'advanceOnly',
    'naturalLineHeight', 'firstLine',
  ]);
  assert.deepEqual(extraNorm, expected);
  assert.deepEqual(Array.from(encodeTextBundle(extra)), Array.from(expectedBytes));
  assert.equal(textBundleContentKey(extraNorm), textBundleContentKey(expected));
  assert.equal(JSON.stringify(extra), extraSnapshot, 'input must not be mutated');

  // provider firstLine omission normalizes to null and matches base bytes
  assert.equal(extraNorm.inline[0].firstLine, null);
});
