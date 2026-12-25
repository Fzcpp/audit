import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_NODE_FLAGS,
  AUDIT_NODE_STRIDE,
  AUDIT_STATUS_OK,
  createAuditKernelSessionSync,
} from '../../kernel/session.mjs';
import {
  encodeStyleRecord,
  encodeTextBundle,
  styleFontMetricsCacheKey,
  textBundleContentKey,
} from '../../src/lk2/frame.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import {
  DECK_VIEWPORT,
  buildDeckCardInstances,
  buildDeckShellInstances,
  buildHudInstances,
  createFullSceneBundle,
} from '../../prototypes/mountir/presets.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(TEST_DIR, '..', '..', 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

function readWasm() {
  return readFileSync(WASM_PATH);
}

function buildFrozenInstances() {
  const shellInst = buildDeckShellInstances();
  const cardInst = buildDeckCardInstances({ count: 22, selectedIndex: 2 });
  cardInst.forEach((c, i) => {
    const col = i % 3;
    const row = Math.floor(i / 3);
    c.x = 22 + col * 122;
    c.y = DECK_VIEWPORT.y + 8 + row * 136;
    c.slots = {
      level: String(10 + (i % 5)),
      progress: Math.round((0.4 + ((i * 7) % 55) / 100) * 100) / 100,
      selected: i === 2,
    };
  });
  const hudInst = buildHudInstances({ handCount: 5 });
  return [...shellInst, ...cardInst, ...hudInst];
}

function isEmptyBundle(bundle) {
  return bundle.text === ''
    && bundle.inline === null
    && bundle.textMetrics === null
    && bundle.fontMetrics === null
    && bundle.metricsRev === 0;
}

async function mountFrozenScene() {
  const page = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: readWasm(),
    textProvider: createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, spaceAdvance: 6 }),
    width: 390,
    height: 844,
  });
  await page.ready;
  const session = page.ownKernelController.bridge.session;
  let captured = null;
  const originalMountTree = session.mountTree;
  session.mountTree = function captureMountTree(treeKey, descriptor) {
    const res = originalMountTree.call(this, treeKey, descriptor);
    if (!captured) captured = { treeKey, descriptor, result: res };
    return res;
  };
  page.mountIR(createFullSceneBundle(), buildFrozenInstances(), { dpr: 1 });
  delete session.mountTree;
  assert.ok(captured, 'own-rust mountIR must go through session.mountTree');
  return { page, session, ...captured };
}

function parseStyleBuffer(session, styleIds) {
  const len = session._writeStyleBuffer(styleIds);
  const buf = session._styleScratch.subarray(0, len);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = dv.getUint32(0, true);
  const entries = [];
  let pos = 4;
  for (let i = 0; i < count; i += 1) {
    const id = dv.getUint32(pos, true);
    const byteLength = dv.getUint32(pos + 4, true);
    entries.push({ id, bytes: Uint8Array.from(buf.subarray(pos + 8, pos + 8 + byteLength)) });
    pos += 8 + byteLength;
  }
  assert.equal(pos, len, 'style buffer length must match parsed entries');
  return { count, entries, bytes: Uint8Array.from(buf) };
}

function expectedFirstFontMetricsBytes(fm) {
  return 12
    + (fm.normalLineHeight == null ? 1 : 5)
    + 4 + 4
    + (fm.primaryNormalLineHeight == null ? 1 : 5)
    + (fm.primaryLineAscent == null ? 1 : 5);
}

test('frozen 29-component mount: style buffer, node records, aux bytes, textRef map and boxes are canonical and stable', async (t) => {
  const { page, session, treeKey, descriptor, result } = await mountFrozenScene();
  let clean = null;
  try {
    assert.equal(result.status, AUDIT_STATUS_OK);
    assert.equal(result.boxCount, 241);
    const record = session._trees.get(treeKey);
    const nodes = record.orderedNodes;
    assert.equal(nodes.length, 241);
    assert.equal(session._stylesById.size, 66);
    assert.equal(session._textIds.size, 12);

    const inputBytes = session._inputScratch.slice(0, nodes.length * AUDIT_NODE_STRIDE);
    const auxBytes = session._auxScratch.slice(0, session._auxLength);

    // Style buffer: each record must equal the canonical slow-path encoding of the normalized style.
    const styleIds = Array.from(session._stylesById.keys());
    const parsedStyles = parseStyleBuffer(session, styleIds);
    assert.equal(parsedStyles.count, styleIds.length);
    for (let i = 0; i < styleIds.length; i += 1) {
      const id = styleIds[i];
      const entry = parsedStyles.entries[i];
      assert.equal(entry.id, id);
      const canonical = encodeStyleRecord(session._stylesById.get(id));
      assert.deepEqual(Array.from(entry.bytes), Array.from(canonical), `style record bytes drift for style ${id}`);
    }

    // Node records + aux slices: canonical tag UTF-8, canonical encodeTextBundle(node.bundle), sequential layout.
    const localIndex = new Map(nodes.map((node, index) => [node.key, index]));
    const simulatedTextIds = new Map();
    let nextTextId = 1;
    let auxPos = 0;
    const dv = new DataView(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength);
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      const base = i * AUDIT_NODE_STRIDE;
      const bundleKey = textBundleContentKey(node.bundle);
      if (!simulatedTextIds.has(bundleKey)) simulatedTextIds.set(bundleKey, nextTextId++);
      assert.equal(node.bundleKey, bundleKey);
      assert.equal(node.textRef, simulatedTextIds.get(bundleKey), `textRef assignment order drift at node ${String(node.key)}`);

      assert.equal(dv.getUint32(base + 0, true), node.kernelNodeId, `kernelNodeId at ${String(node.key)}`);
      assert.equal(dv.getInt32(base + 4, true), node.parentKey === null ? -1 : localIndex.get(node.parentKey), `parentLocal at ${String(node.key)}`);
      assert.equal(dv.getUint32(base + 8, true), node.styleId, `styleId at ${String(node.key)}`);
      let expectedFlags = AUDIT_NODE_FLAGS.HAS_TEXT;
      if (node.firstLine) {
        expectedFlags |= AUDIT_NODE_FLAGS.FIRST_LINE;
        if (node.firstLine.fontMetrics) expectedFlags |= AUDIT_NODE_FLAGS.HAS_FIRST_FONT_METRICS;
      }
      if (node.intrinsic) expectedFlags |= AUDIT_NODE_FLAGS.HAS_INTRINSIC;
      if (node.transformContainingBlock) expectedFlags |= AUDIT_NODE_FLAGS.TRANSFORM_CB;
      assert.equal(dv.getUint32(base + 12, true), expectedFlags, `flags at ${String(node.key)}`);
      assert.equal(dv.getUint32(base + 20, true), node.order >>> 0, `order at ${String(node.key)}`);
      assert.equal(dv.getUint32(base + 28, true), node.firstLine ? node.firstLine.styleId : 0, `firstStyleId at ${String(node.key)}`);
      assert.equal(dv.getUint32(base + 40, true), node.colSpan || 1, `colSpan at ${String(node.key)}`);
      assert.equal(dv.getUint32(base + 44, true), node.rowSpan || 1, `rowSpan at ${String(node.key)}`);
      assert.equal(dv.getUint32(base + 56, true), node.parentKernelNodeId || 0, `parentKernelNodeId at ${String(node.key)}`);

      const tagOff = dv.getUint32(base + 48, true);
      const tagLen = dv.getUint32(base + 52, true);
      const expectedTag = Buffer.from(node.tag || '', 'utf8');
      assert.equal(tagOff, auxPos, `tagOff layout at ${String(node.key)}`);
      assert.equal(tagLen, expectedTag.length, `tagLen at ${String(node.key)}`);
      assert.ok(Buffer.from(auxBytes.subarray(tagOff, tagOff + tagLen)).equals(expectedTag), `tag bytes at ${String(node.key)}`);
      auxPos += tagLen;

      const textBundleOff = dv.getUint32(base + 16, true);
      const expectedBundle = encodeTextBundle(node.bundle);
      assert.equal(textBundleOff, auxPos, `textBundleOff layout at ${String(node.key)}`);
      assert.deepEqual(
        Array.from(auxBytes.subarray(textBundleOff, textBundleOff + expectedBundle.length)),
        Array.from(expectedBundle),
        `text bundle bytes at ${String(node.key)}`,
      );
      auxPos += expectedBundle.length;

      if (node.firstLine && node.firstLine.fontMetrics) {
        assert.equal(dv.getUint32(base + 24, true), auxPos, `firstFontOff layout at ${String(node.key)}`);
        auxPos += expectedFirstFontMetricsBytes(node.firstLine.fontMetrics);
      } else {
        assert.equal(dv.getUint32(base + 24, true), 0, `firstFontOff zero at ${String(node.key)}`);
      }
    }
    assert.equal(auxPos, session._auxLength, 'aux layout must cover the exact aux length');
    assert.equal(textBundleContentKey(nodes[0].bundle), textBundleContentKey({
      text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0,
    }));
    assert.equal(simulatedTextIds.size, session._textIds.size);

    // Cache accounting: 66 style record encodes, shared font-signature cache, non-empty texts only, shared tags, empty skips.
    const styles = Array.from(session._stylesById.values());
    const expectedFontKeys = new Set(styles.map((style) => styleFontMetricsCacheKey(style))).size;
    const nonEmptyKeys = new Set();
    let emptyNodes = 0;
    for (const node of nodes) {
      if (isEmptyBundle(node.bundle)) emptyNodes += 1;
      else nonEmptyKeys.add(textBundleContentKey(node.bundle));
    }
    const uniqueTags = new Set(nodes.map((node) => node.tag));
    assert.ok(emptyNodes >= 200, `frozen scene expected >=200 empty-bundle nodes, got ${emptyNodes}`);
    assert.ok(expectedFontKeys < styles.length, 'frozen scene must share font signature keys across distinct styles');
    assert.equal(session._cacheStats.styleRecordEncodes, styles.length);
    assert.equal(session._cacheStats.fontMetricsIdComputes, expectedFontKeys);
    assert.equal(session._cacheStats.textBundleEncodes, nonEmptyKeys.size);
    assert.equal(session._encodedTextById.size, nonEmptyKeys.size);
    assert.equal(session._cacheStats.tagEncodes, uniqueTags.size);
    assert.equal(session._cacheStats.emptyBundleSkips, emptyNodes);
    assert.equal(session._fontMetricsIdCache.size, expectedFontKeys);
    assert.equal(session._tagBytesCache.size, uniqueTags.size);

    // Cross-session determinism: fresh session + deep-cloned descriptor yields byte-identical buffers and 0px box diffs.
    const cleanInstance = await WebAssembly.instantiate(readWasm());
    clean = createAuditKernelSessionSync(cleanInstance.instance.exports);
    const cleanResult = clean.mountTree('clean', structuredClone(descriptor));
    assert.equal(cleanResult.status, AUDIT_STATUS_OK);
    assert.deepEqual(Array.from(cleanResult.boxesSoA.raw), Array.from(result.boxesSoA.raw), 'box SoA must match fresh-session mount');
    assert.deepEqual(Array.from(cleanResult.boxesSoA.nodeKeys), Array.from(result.boxesSoA.nodeKeys));
    assert.deepEqual(Array.from(clean._inputScratch.subarray(0, nodes.length * AUDIT_NODE_STRIDE)), Array.from(inputBytes));
    assert.deepEqual(Array.from(clean._auxScratch.subarray(0, clean._auxLength)), Array.from(auxBytes));
    const cleanStyleIds = Array.from(clean._stylesById.keys());
    assert.deepEqual(Array.from(parseStyleBuffer(clean, cleanStyleIds).bytes), Array.from(parsedStyles.bytes));

    // Cached remount on the same session: zero new encodes and bounded wall-clock time.
    const beforeStats = { ...session._cacheStats };
    const beforeStyleRefs = new Map(session._styleRecordsById);
    const beforeTextRefs = new Map(session._encodedTextById);
    const remountSamples = [];
    for (let i = 0; i < 3; i += 1) {
      const t0 = performance.now();
      const res = session.mountTree(`remount-${i}`, structuredClone(descriptor));
      remountSamples.push(performance.now() - t0);
      assert.equal(res.status, AUDIT_STATUS_OK);
      assert.equal(res.boxCount, 241);
    }
    assert.equal(session._cacheStats.styleRecordEncodes, beforeStats.styleRecordEncodes, 'remount must reuse encoded style records');
    assert.equal(session._cacheStats.fontMetricsIdComputes, beforeStats.fontMetricsIdComputes, 'remount must reuse font metrics ids');
    assert.equal(session._cacheStats.textBundleEncodes, beforeStats.textBundleEncodes, 'remount must reuse encoded text bundles');
    assert.equal(session._cacheStats.tagEncodes, beforeStats.tagEncodes, 'remount must reuse encoded tags');
    for (const [id, bytes] of beforeStyleRefs) assert.equal(session._styleRecordsById.get(id), bytes, `style record cache replaced for id ${id}`);
    for (const [id, bytes] of beforeTextRefs) assert.equal(session._encodedTextById.get(id), bytes, `text bundle cache replaced for id ${id}`);
    const sortedRemounts = remountSamples.slice().sort((a, b) => a - b);
    const medianMs = sortedRemounts[1];
    t.diagnostic(`frozen 241-node cached remount median=${medianMs.toFixed(2)}ms (${remountSamples.map((v) => v.toFixed(2)).join(', ')})`);
    assert.ok(medianMs < 40, `cached 241-node remount regressed: median ${medianMs.toFixed(2)}ms >= 40ms`);
  } finally {
    if (clean) clean.disposeAll();
    page.dispose();
  }
});

function simpleDescriptor() {
  const sharedStyle = { display: 'block', width: '120px', height: '40px', fontSize: '14px' };
  const flexStyle = { display: 'flex', width: '200px', height: '30px', columnGap: '4px' };
  return {
    viewport: { width: 400, height: 300, dpr: 1 },
    nodes: [
      { key: 'root', tag: 'div', style: sharedStyle },
      { key: 'a', parentKey: 'root', tag: 'span', style: sharedStyle, text: 'hello', advances: [5, 5, 5, 5, 5] },
      { key: 'b', parentKey: 'root', tag: 'span', style: sharedStyle, text: 'hello', advances: [5, 5, 5, 5, 5] },
      { key: 'c', parentKey: 'root', tag: 'section', style: flexStyle, text: 'world', advances: [6, 6, 6, 6, 6] },
      { key: 'd', parentKey: 'root', tag: 'div', style: flexStyle },
      { key: 'e', parentKey: 'root', tag: '', style: { width: '10px', height: '10px' } },
    ],
  };
}

function boxByKey(result, key) {
  const index = result.boxesSoA.nodeKeys.indexOf(key);
  assert.ok(index >= 0, `missing box for ${key}`);
  return {
    x: result.boxesSoA.x[index],
    y: result.boxesSoA.y[index],
    w: result.boxesSoA.w[index],
    h: result.boxesSoA.h[index],
  };
}

test('style/text caches: empty-bundle skip, duplicate interning, delta reuse and failed-mount rollback stay consistent', async () => {
  const instance = await WebAssembly.instantiate(readWasm());
  const session = createAuditKernelSessionSync(instance.instance.exports);
  try {
    const counts = { intern: 0, empty: 0 };
    const origIntern = session._internTextBundle;
    const origEmpty = session._internEmptyTextBundle;
    session._internTextBundle = function countedIntern(...args) {
      counts.intern += 1;
      return origIntern.apply(this, args);
    };
    session._internEmptyTextBundle = function countedEmpty(...args) {
      counts.empty += 1;
      return origEmpty.apply(this, args);
    };
    const first = session.mountTree('simple', simpleDescriptor());
    delete session._internTextBundle;
    delete session._internEmptyTextBundle;
    assert.equal(first.status, AUDIT_STATUS_OK);
    assert.equal(first.boxCount, 6);
    assert.equal(counts.intern, 3, 'only text-bearing nodes may call _internTextBundle');
    assert.equal(counts.empty, 3, 'nodes without bundle inputs must take the empty-bundle fast path');

    const record = session._trees.get('simple');
    const node = (key) => record.nodes.get(key);
    assert.equal(node('a').textRef, node('b').textRef, 'identical text bundles must share textRef');
    assert.notEqual(node('c').textRef, node('a').textRef);
    assert.equal(node('root').textRef, node('d').textRef);
    assert.equal(node('root').textRef, node('e').textRef);
    assert.equal(node('a').bundleKey, node('b').bundleKey);
    assert.equal(node('root').bundleKey, textBundleContentKey({ text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 }));

    assert.equal(session._stylesById.size, 4, 'default + shared + flex + e styles');
    assert.equal(session._textIds.size, 3, 'empty + hello + world text ids');
    assert.equal(session._cacheStats.styleRecordEncodes, 4);
    assert.equal(session._cacheStats.fontMetricsIdComputes, 2, 'shared 14px font signature + default font signature');
    assert.equal(session._cacheStats.textBundleEncodes, 2);
    assert.equal(session._encodedTextById.size, 2);
    assert.equal(session._cacheStats.tagEncodes, 4, 'div/span/section/empty tag bytes');
    assert.equal(session._cacheStats.emptyBundleSkips, 3);

    const styleRefsBefore = new Map(session._styleRecordsById);
    const textRefsBefore = new Map(session._encodedTextById);
    const statsBeforeRemount = { ...session._cacheStats };
    const second = session.mountTree('simple2', simpleDescriptor());
    assert.equal(second.status, AUDIT_STATUS_OK);
    assert.deepEqual(Array.from(second.boxesSoA.raw), Array.from(first.boxesSoA.raw));
    assert.equal(session._cacheStats.styleRecordEncodes, statsBeforeRemount.styleRecordEncodes);
    assert.equal(session._cacheStats.fontMetricsIdComputes, statsBeforeRemount.fontMetricsIdComputes);
    assert.equal(session._cacheStats.textBundleEncodes, statsBeforeRemount.textBundleEncodes);
    assert.equal(session._cacheStats.tagEncodes, statsBeforeRemount.tagEncodes);
    assert.equal(session._cacheStats.emptyBundleSkips, statsBeforeRemount.emptyBundleSkips + 3);
    for (const [id, bytes] of styleRefsBefore) assert.equal(session._styleRecordsById.get(id), bytes);
    for (const [id, bytes] of textRefsBefore) assert.equal(session._encodedTextById.get(id), bytes);

    // Text-less style patch reuses the node's bundle/textRef without re-intern or re-encode.
    const statsBeforePatch = { ...session._cacheStats };
    const dTextRef = node('d').textRef;
    const patchStyle = { display: 'flex', width: '77px', height: '30px', columnGap: '4px' };
    const styleOnly = session.updateDelta('simple', { nodes: [{ key: 'd', style: patchStyle }] });
    assert.equal(styleOnly.status, AUDIT_STATUS_OK);
    assert.equal(node('d').textRef, dTextRef, 'style-only patch must keep the existing textRef');
    assert.equal(node('d').bundleKey, textBundleContentKey({ text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 }));
    assert.equal(session._cacheStats.styleRecordEncodes, statsBeforePatch.styleRecordEncodes + 1);
    assert.equal(session._cacheStats.fontMetricsIdComputes, statsBeforePatch.fontMetricsIdComputes);
    assert.equal(session._cacheStats.textBundleEncodes, statsBeforePatch.textBundleEncodes);
    assert.equal(boxByKey(styleOnly, 'd').w, 77);

    // Style+text patch registers one new style and one new text bundle; delta buffers carry canonical bytes.
    const statsBeforeNew = { ...session._cacheStats };
    const newStyle = { display: 'block', width: '88px', height: '22px' };
    const newNodePatch = { key: 'd', style: newStyle, text: 'fresh', advances: [7, 7, 7, 7, 7] };
    const newPatch = session.updateDelta('simple', { nodes: [newNodePatch] });
    assert.equal(newPatch.status, AUDIT_STATUS_OK);
    assert.equal(session._cacheStats.styleRecordEncodes, statsBeforeNew.styleRecordEncodes + 1);
    assert.equal(session._cacheStats.fontMetricsIdComputes, statsBeforeNew.fontMetricsIdComputes, 'new style shares default font signature');
    assert.equal(session._cacheStats.textBundleEncodes, statsBeforeNew.textBundleEncodes + 1);
    assert.equal(session._cacheStats.tagEncodes, statsBeforeNew.tagEncodes);
    assert.equal(session._cacheStats.emptyBundleSkips, statsBeforeNew.emptyBundleSkips);
    assert.equal(boxByKey(newPatch, 'd').w, 88);

    const deltaNode = node('d');
    const deltaRec = new DataView(session._inputScratch.buffer, session._inputScratch.byteOffset, session._inputScratch.byteLength);
    assert.equal(deltaRec.getUint32(0, true), deltaNode.kernelNodeId);
    assert.equal(deltaRec.getUint32(8, true), deltaNode.styleId);
    const deltaTagLen = deltaRec.getUint32(52, true);
    assert.equal(deltaTagLen, 3);
    assert.equal(Buffer.from(session._auxScratch.subarray(0, 3)).toString('utf8'), 'div');
    const deltaTextOff = deltaRec.getUint32(16, true);
    const expectedDeltaText = encodeTextBundle(deltaNode.bundle);
    assert.deepEqual(
      Array.from(session._auxScratch.subarray(deltaTextOff, deltaTextOff + expectedDeltaText.length)),
      Array.from(expectedDeltaText),
    );
    const newStyleId = deltaNode.styleId;
    const parsedDeltaStyle = parseStyleBuffer(session, [newStyleId]);
    assert.equal(parsedDeltaStyle.count, 1);
    assert.deepEqual(
      Array.from(parsedDeltaStyle.entries[0].bytes),
      Array.from(encodeStyleRecord(session._stylesById.get(newStyleId))),
    );

    // Switching back to an already-registered style reuses both style record and textRef caches.
    const statsBeforeReuse = { ...session._cacheStats };
    const dRefAfterText = node('d').textRef;
    const reuse = session.updateDelta('simple', { nodes: [{ key: 'd', style: { display: 'flex', width: '200px', height: '30px', columnGap: '4px' } }] });
    assert.equal(reuse.status, AUDIT_STATUS_OK);
    assert.equal(session._cacheStats.styleRecordEncodes, statsBeforeReuse.styleRecordEncodes);
    assert.equal(session._cacheStats.textBundleEncodes, statsBeforeReuse.textBundleEncodes);
    assert.equal(node('d').textRef, dRefAfterText);
    assert.equal(boxByKey(reuse, 'd').w, 200);

    // Failed canonical Full must roll back uncommitted style/text caches (including already-encoded bytes).
    const sizesBeforeFail = {
      styles: session._stylesById.size,
      styleIds: session._styleIds.size,
      styleKeys: session._styleKeysById.size,
      styleRecords: session._styleRecordsById.size,
      texts: session._textIds.size,
      encodedTexts: session._encodedTextById.size,
    };
    const api = session.exports;
    session.exports = { ...api, audit_step: () => 2 };
    let failed;
    try {
      failed = session.mountTree('fail-tree', {
        viewport: { width: 200, height: 200, dpr: 1 },
        nodes: [
          {
            key: 'f',
            tag: 'article',
            style: { width: '13px', height: '13px', fontFamily: 'UniqueFailureFont', fontSize: '13px' },
            text: 'unique-failure-text',
            advances: [3, 3, 3, 3, 3, 3, 3, 3, 3],
          },
        ],
      });
    } finally {
      session.exports = api;
    }
    assert.equal(failed.status, 2);
    assert.equal(failed.needsFull, true);
    assert.equal(session._stylesById.size, sizesBeforeFail.styles, 'failed mount leaked styles');
    assert.equal(session._styleIds.size, sizesBeforeFail.styleIds, 'failed mount leaked style ids');
    assert.equal(session._styleKeysById.size, sizesBeforeFail.styleKeys, 'failed mount leaked style keys');
    assert.equal(session._styleRecordsById.size, sizesBeforeFail.styleRecords, 'failed mount leaked encoded style records');
    assert.equal(session._textIds.size, sizesBeforeFail.texts, 'failed mount leaked text ids');
    assert.equal(session._encodedTextById.size, sizesBeforeFail.encodedTexts, 'failed mount leaked encoded text bundles');
    for (const [id, key] of session._styleKeysById) {
      assert.equal(session._styleIds.get(key), id, 'style key/id maps must remain bijective after rollback');
    }
    const liveStyleIds = new Set(session._stylesById.keys());
    for (const id of session._styleRecordsById.keys()) assert.ok(liveStyleIds.has(id), `encoded style cache leaked rolled-back id ${id}`);
    const liveTextIds = new Set(session._textIds.values());
    for (const id of session._encodedTextById.keys()) assert.ok(liveTextIds.has(id), `encoded text cache leaked rolled-back id ${id}`);

    // Session keeps working after rollback.
    const afterFail = session.updateDelta('simple', { nodes: [{ key: 'e', style: { width: '33px', height: '11px' } }] });
    assert.equal(afterFail.status, AUDIT_STATUS_OK);
    assert.equal(boxByKey(afterFail, 'e').w, 33);
  } finally {
    session.disposeAll();
  }
});
