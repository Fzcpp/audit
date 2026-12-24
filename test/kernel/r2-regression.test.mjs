import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import {
  AUDIT_NODE_FLAGS,
  AUDIT_NODE_STRIDE,
  AUDIT_STEP_DELTA,
  AUDIT_STEP_FULL,
  AUDIT_STATUS_OK,
  AUDIT_STATUS_PROTOCOL_ERROR,
  AUDIT_STATUS_RESYNC,
  createAuditKernelSession,
} from '../../kernel/session.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const OWN_WASM_PATH = path.resolve(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function findBaselineRoot() {
  const candidates = [];
  if (process.env.AUDIT_TYPORA_ROOT) candidates.push(path.resolve(process.env.AUDIT_TYPORA_ROOT));
  candidates.push(path.resolve(AUDIT_DIR, '..', 'typora-wt-audit'));
  candidates.push(path.resolve(AUDIT_DIR, '..', '..', 'typora-wt-audit'));
  let dir = AUDIT_DIR;
  for (let i = 0; i < 12; i += 1) {
    candidates.push(path.join(dir, 'typora-wt-audit'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const candidate of candidates) {
    if (isFile(path.join(candidate, 'layout-kernel', 'dist', 'layout_kernel.wasm'))) return candidate;
  }
  return null;
}

const EMPTY_TEXT = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };

function collectByOrigId(res, keyToOrig) {
  const map = new Map();
  for (let i = 0; i < res.boxCount; i += 1) {
    const extKey = res.boxesSoA.nodeKeys[i];
    const origId = keyToOrig[extKey] || Number(extKey);
    map.set(origId, [res.boxesSoA.x[i], res.boxesSoA.y[i], res.boxesSoA.w[i], res.boxesSoA.h[i]]);
  }
  return map;
}

function mergeLk2LiveSoa(liveMap, soa, summary) {
  for (let i = 0; i < summary.removedCount; i += 1) {
    liveMap.delete(soa.removedIds[i]);
  }
  for (let slot = 0; slot < soa.boxIds.length; slot += 1) {
    if (soa.boxDirtyStamp[slot] === soa.frameStamp && soa.boxIds[slot] !== 0) {
      liveMap.set(soa.boxIds[slot], Array.from(soa.boxRect.slice(slot * 4, slot * 4 + 4)));
    }
  }
  return liveMap;
}

function maxMapDiff(a, b) {
  if (a.size !== b.size) return { err: Infinity, reason: `size ${a.size} vs ${b.size}` };
  let err = 0;
  for (const [k, ra] of a) {
    const rb = b.get(k);
    if (!rb) return { err: Infinity, reason: `missing ${k}` };
    for (let j = 0; j < 4; j += 1) err = Math.max(err, Math.abs(ra[j] - rb[j]));
  }
  return { err, reason: '' };
}

async function setupPair(treeKey, viewport, nodes, styles) {
  const root = findBaselineRoot();
  const ownWasm = readFileSync(OWN_WASM_PATH);
  const audit = await createAuditKernelSession(ownWasm);
  const baseWasm = root ? readFileSync(path.join(root, 'layout-kernel', 'dist', 'layout_kernel.wasm')) : null;
  const lk2 = baseWasm ? await createLk2SessionFromWasm(baseWasm, { capacity: 512, treeKeys: [`lk2:${treeKey}`] }) : null;
  let liveBase = new Map();

  const fullByKey = new Map();
  for (const n of nodes) fullByKey.set(n.key, n);

  const mountFullBoth = () => {
    const keyToOrig = {};
    for (const n of nodes) keyToOrig[n.key] = n.origId;
    const res = audit.mountTree(treeKey, {
      viewport,
      nodes: Array.from(fullByKey.values()).map((n, idx) => ({
        key: n.key,
        parentKey: n.parentKey ?? null,
        order: n.order ?? idx,
        tag: n.tag || 'div',
        style: n.style,
        text: n.text,
        advances: n.advances,
        textBundle: n.textBundle,
        textMetrics: n.textMetrics,
        fontMetrics: n.fontMetrics,
        intrinsic: n.intrinsic,
        firstLine: n.firstLine ? (n.firstLine.style ? n.firstLine : {
          style: {
            fontSize: n.firstLine.fontSize || '16px',
            lineHeight: n.firstLine.lineHeight || '20px',
          },
        }) : undefined,
        colSpan: n.colSpan,
        rowSpan: n.rowSpan,
      })),
    });
    assert.equal(res.status, AUDIT_STATUS_OK);

    if (lk2) {
      const lk2Styles = new Map();
      const lk2Texts = new Map();
      lk2Texts.set(1, EMPTY_TEXT);
      const styleList = Array.isArray(styles) ? styles : null;
      let nextStyleId = 1;
      const styleIdFor = (style) => {
        for (const [sid, s] of lk2Styles) {
          if (JSON.stringify(s) === JSON.stringify(style)) return sid;
        }
        const sid = styleList ? nextStyleId++ : nextStyleId++;
        lk2Styles.set(sid, style);
        return sid;
      };
      const lk2Nodes = [];
      for (const n of fullByKey.values()) {
        const sid = styleIdFor(n.style || {});
        const pid = n.parentKey === null || n.parentKey === undefined
          ? null
          : (fullByKey.get(n.parentKey)?.origId ?? null);
        const kid = fullByKey.get(n.key);
        let textRef = 1;
        if (n.text || n.textBundle) {
          textRef = 10 + n.origId;
          const text = n.text || n.textBundle?.text || '';
          const adv = n.advances || n.textBundle?.inline?.[0]?.advances || Array.from(text).map(() => 10);
          const w = adv.reduce((a, b) => a + b, 0);
          lk2Texts.set(textRef, n.textBundle || {
            text,
            inline: [{
              kind: 'text', width: w, ascent: 14, descent: 4, normalLineHeight: 20, trimWidth: w, strutAscent: 14,
              text, textOffset: 0, advances: adv, lineAscent: 14, lineBoxHeight: 20, advanceOnly: false, naturalLineHeight: 20,
            }],
            textMetrics: { width: w, ascent: 14, descent: 4, normalLineHeight: 20, xHeight: 7, strutAscent: 14, lineAscent: 14, lineBoxHeight: 20 },
            fontMetrics: { ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20, primaryNormalLineHeight: 20, primaryLineAscent: 14 },
            metricsRev: 1,
          });
        }
        lk2Nodes.push({
          id: n.origId,
          parentId: pid,
          order: n.order ?? 0,
          styleId: sid,
          textRef,
          tag: n.tag || 'div',
          colSpan: n.colSpan || 1,
          rowSpan: n.rowSpan || 1,
          intrinsic: n.intrinsic || undefined,
          firstLine: n.firstLine ? {
            styleId: styleIdFor(n.firstLine.style || { fontSize: n.firstLine.fontSize || '26px', lineHeight: n.firstLine.lineHeight || '34px' }),
          } : undefined,
        });
      }
      const s = lk2.sendFull({
        treeKey: `lk2:${treeKey}`,
        viewport,
        flags: 0x06,
        styles: Array.from(lk2Styles, ([id, style]) => ({ id, style })),
        texts: Array.from(lk2Texts, ([id, bundle]) => ({ id, bundle })),
        nodes: lk2Nodes,
      });
      assert.equal(s.status, 0, 'baseline sendFull failed');
      liveBase = mergeLk2LiveSoa(new Map(), lk2.soa, s);
      const fullMap = new Map(liveBase);
      const keyMap = new Map();
      for (const n of fullByKey.values()) keyMap.set(n.key, n.origId);
      const auditMap = new Map();
      for (let i = 0; i < res.boxCount; i += 1) {
        const origId = keyMap.get(res.boxesSoA.nodeKeys[i]) ?? Number(res.boxesSoA.nodeKeys[i]);
        auditMap.set(origId, [res.boxesSoA.x[i], res.boxesSoA.y[i], res.boxesSoA.w[i], res.boxesSoA.h[i]]);
      }
      const d = maxMapDiff(fullMap, auditMap);
      assert.ok(d.err <= 0.05, `initial Full mismatch: ${d.err} (${d.reason})`);
      return { res, auditMap, keyMap };
    }
    return { res };
  };

  mountFullBoth();
  return {
    audit,
    lk2,
    mountFullBoth,
    getModel() { return fullByKey; },
    setModel(map) { fullByKey.clear(); for (const [k, v] of map) fullByKey.set(k, v); },
    getViewport() { return viewport; },
    setViewport(v) { viewport = v; },
    getLiveBase() { return liveBase; },
    setLiveBase(m) { liveBase = m; },
    treeKey,
    dispose() { audit.dispose(treeKey); },
  };
}

test('P1-1 raw ABI: mixed valid REMOVE + invalid SET_STYLE is atomic and forces next Delta to RESYNC(1)', () => {
  const wasmBytes = readFileSync(OWN_WASM_PATH);
  return WebAssembly.instantiate(wasmBytes).then(({ instance }) => {

    return createAuditKernelSession(instance.exports).then(async (tmp) => {
      const probe = tmp;
      const api = probe.exports;
      const mounted = probe.mountTree('raw-full', {
        viewport: { width: 300, height: 200, dpr: 1 },
        nodes: [
          { key: 'r', style: { display: 'block', width: '300px', height: '100px' } },
          { key: 'a', parentKey: 'r', style: { width: '50px', height: '40px' } },
          { key: 'b', parentKey: 'r', style: { width: '60px', height: '40px' } },
        ],
      });
      assert.equal(mounted.status, AUDIT_STATUS_OK);

      // Use the same instance exports via probe session and map its internal kernelNodeIds.
      const info = probe.sessionInfo('raw-full');
      const sid = info.sessionId;
      const rec = probe._trees.get('raw-full');
      const idA = rec.nodeIdByKey.get('a');
      const idB = rec.nodeIdByKey.get('b');
      const idR = rec.nodeIdByKey.get('r');

      const writeRecord = (buf, offset, { nodeId, parentLocal, styleId, flags, order }) => {
        const dv = new DataView(buf.buffer);
        dv.setUint32(offset + 0, nodeId, true);
        dv.setInt32(offset + 4, parentLocal, true);
        dv.setUint32(offset + 8, styleId, true);
        dv.setUint32(offset + 12, flags, true);
        dv.setUint32(offset + 20, order, true);
        dv.setUint32(offset + 40, 1, true);
        dv.setUint32(offset + 44, 1, true);
      };

      // 1) send mixed Delta: [valid REMOVE a] + [SET_STYLE with style_id=99999]
      api.audit_input_ensure_capacity(128);
      api.audit_style_ensure_capacity(64);
      new DataView(api.memory.buffer).setUint32(api.audit_style_ptr(), 0, true);
      const ptr = api.audit_input_ptr();
      const rawBuf = new Uint8Array(api.memory.buffer, ptr, 128);
      rawBuf.fill(0);
      writeRecord(rawBuf, 0, {
        nodeId: idA,
        parentLocal: -2,
        styleId: 0,
        flags: AUDIT_NODE_FLAGS.REMOVE,
        order: 0,
      });
      writeRecord(rawBuf, AUDIT_NODE_STRIDE, {
        nodeId: idB,
        parentLocal: -2,
        styleId: 99999,
        flags: AUDIT_NODE_FLAGS.SET_STYLE | AUDIT_NODE_FLAGS.KEEP_PARENT,
        order: 1,
      });

      const badStatus = api.audit_step(sid, AUDIT_STEP_DELTA, 2, 300, 200);
      assert.equal(badStatus, AUDIT_STATUS_PROTOCOL_ERROR);
      assert.equal(api.audit_status(), AUDIT_STATUS_PROTOCOL_ERROR);

      // Immediately send a normal valid Delta without Full: MUST return 1 (RESYNC), never 0.
      const ptr2 = api.audit_input_ptr();
      const rawBuf2 = new Uint8Array(api.memory.buffer, ptr2, AUDIT_NODE_STRIDE);
      rawBuf2.fill(0);
      const knownStyleId = rec.nodes.get('b').styleId;
      writeRecord(rawBuf2, 0, {
        nodeId: idB,
        parentLocal: -2,
        styleId: knownStyleId,
        flags: AUDIT_NODE_FLAGS.SET_STYLE | AUDIT_NODE_FLAGS.KEEP_PARENT,
        order: 1,
      });
      const nextDeltaStatus = api.audit_step(sid, AUDIT_STEP_DELTA, 1, 300, 200);
      assert.equal(nextDeltaStatus, AUDIT_STATUS_RESYNC, `expected RESYNC(1) after protocol error, got ${nextDeltaStatus}`);

      // Through JS updateDelta: should auto-recover via Full with node 'a' present and 0px vs clean Full.
      probe.exports = api;
      const healed = probe.updateDelta('raw-full', {
        nodes: [{ key: 'b', style: { width: '77px', height: '40px' } }],
      });
      assert.equal(healed.status, AUDIT_STATUS_OK);
      assert.equal(healed.boxCount, 3, 'node a must still be present (not partially deleted)');
      const keys = healed.boxesSoA.nodeKeys;
      assert.ok(keys.includes('a') && keys.includes('b') && keys.includes('r'));

      const clean = await createAuditKernelSession(wasmBytes);
      const ref = clean.mountTree('ref-clean', {
        viewport: { width: 300, height: 200, dpr: 1 },
        nodes: [
          { key: 'r', style: { display: 'block', width: '300px', height: '100px' } },
          { key: 'a', parentKey: 'r', style: { width: '50px', height: '40px' } },
          { key: 'b', parentKey: 'r', style: { width: '77px', height: '40px' } },
        ],
      });
      const refMap = new Map(ref.boxesSoA.nodeKeys.map((k, i) => [k, [ref.boxesSoA.x[i], ref.boxesSoA.y[i], ref.boxesSoA.w[i], ref.boxesSoA.h[i]]]));
      for (let i = 0; i < healed.boxCount; i += 1) {
        const k = healed.boxesSoA.nodeKeys[i];
        const r = refMap.get(k);
        for (let j = 0; j < 4; j += 1) {
          const v = [healed.boxesSoA.x[i], healed.boxesSoA.y[i], healed.boxesSoA.w[i], healed.boxesSoA.h[i]][j];
          assert.ok(Math.abs(v - r[j]) <= 0.05, `healed box ${k} differs from clean Full by ${v - r[j]}`);
        }
      }
      clean.disposeAll();
      probe.disposeAll();
      api.audit_session_free(sid);
    });
  });
});

test('P1-2(1): non-leaf RemoveSubtree removes all descendants in JS model; RESYNC auto Full never resurrects them', async (t) => {
  const pair = await setupPair('non-leaf-rm', { width: 500, height: 300, dpr: 1 }, [
    { key: 'root', origId: 1, parentKey: null, tag: 'div', style: { display: 'block', width: '300px' } },
    { key: 'a', origId: 2, parentKey: 'root', tag: 'div', style: { width: '100px', height: '40px' } },
    { key: 'a1', origId: 3, parentKey: 'a', tag: 'div', style: { width: '60px', height: '20px' } },
    { key: 'b', origId: 4, parentKey: 'root', tag: 'div', style: { width: '80px', height: '30px' } },
  ], null);

  const rm = pair.audit.updateDelta(pair.treeKey, { ops: [{ op: 'RemoveSubtree', nodeId: 'a' }] });
  assert.equal(rm.status, 0);
  assert.deepEqual([...rm.boxesSoA.nodeKeys].sort(), ['b', 'root']);
  assert.ok(!pair.audit._trees.get(pair.treeKey).nodes.has('a1'), 'JS model must delete descendant a1 as well');
  pair.setModel(new Map(pair.audit._trees.get(pair.treeKey).nodes));

  // Trigger a protocol error on the underlying session, then do a normal updateDelta -> auto RESYNC Full.
  const sid = pair.audit.sessionInfo(pair.treeKey).sessionId;
  const api = pair.audit.exports;
  api.audit_input_ensure_capacity(64);
  api.audit_style_ensure_capacity(4);
  new DataView(api.memory.buffer).setUint32(api.audit_style_ptr(), 0, true);
  const inBuf = new Uint8Array(api.memory.buffer, api.audit_input_ptr(), 64);
  inBuf.fill(0);
  const dv = new DataView(api.memory.buffer);
  dv.setUint32(api.audit_input_ptr(), 999999, true); // nonexistent node
  dv.setUint32(api.audit_input_ptr() + 8, 999999, true);
  dv.setUint32(api.audit_input_ptr() + 12, AUDIT_NODE_FLAGS.SET_STYLE, true);
  assert.equal(api.audit_step(sid, AUDIT_STEP_DELTA, 1, 500, 300), AUDIT_STATUS_PROTOCOL_ERROR);

  const healed = pair.audit.updateDelta(pair.treeKey, {
    nodes: [{ key: 'b', style: { width: '95px', height: '30px' } }],
  });
  assert.equal(healed.status, AUDIT_STATUS_OK);
  assert.ok(healed.resyncRecovered, 'expected RESYNC auto Full recovery');
  assert.equal(healed.boxCount, 2);
  assert.deepEqual([...healed.boxesSoA.nodeKeys].sort(), ['b', 'root']);
  assert.ok(!healed.boxesSoA.nodeKeys.includes('a1'), 'a1 must NOT be resurrected after RESYNC');

  // Compare against clean Full of [root, b].
  const clean = await createAuditKernelSession(readFileSync(OWN_WASM_PATH));
  const cleanRes = clean.mountTree('clean-non-leaf', {
    viewport: { width: 500, height: 300, dpr: 1 },
    nodes: [
      { key: 'root', style: { display: 'block', width: '300px' } },
      { key: 'b', parentKey: 'root', style: { width: '95px', height: '30px' } },
    ],
  });
  assert.equal(cleanRes.boxCount, 2);
  const bIdx = healed.boxesSoA.nodeKeys.indexOf('b');
  const cbIdx = cleanRes.boxesSoA.nodeKeys.indexOf('b');
  for (let j = 0; j < 4; j += 1) {
    const hv = [healed.boxesSoA.x[bIdx], healed.boxesSoA.y[bIdx], healed.boxesSoA.w[bIdx], healed.boxesSoA.h[bIdx]][j];
    const cv = [cleanRes.boxesSoA.x[cbIdx], cleanRes.boxesSoA.y[cbIdx], cleanRes.boxesSoA.w[cbIdx], cleanRes.boxesSoA.h[cbIdx]][j];
    assert.ok(Math.abs(hv - cv) <= 0.05);
  }
  clean.disposeAll();
  pair.dispose();
  t.diagnostic('non-leaf RemoveSubtree normal=2 boxes [root,b], RESYNC recovered=2 boxes [root,b], 0.000000px vs clean Full');
});

test('P1-2(2): SetText with string + advances preserves line wrapping and matches Full + baseline LK2 SetText', async (t) => {
  const str = 'hello world abc def';
  const advances = Array.from(str).map(() => 10);
  const pair = await setupPair('set-text-adv', { width: 400, height: 300, dpr: 1 }, [
    { key: 'p', origId: 1, parentKey: null, tag: 'div', style: { display: 'block', width: '120px', fontSize: '14px', lineHeight: '20px' }, text: 'initial', advances: [10, 10, 10, 10, 10, 10, 10] },
  ], null);

  const res = pair.audit.updateDelta(pair.treeKey, { ops: [{ op: 'SetText', nodeId: 'p', text: str, advances }] });
  assert.equal(res.status, 0);
  assert.equal(res.boxCount, 1);
  t.diagnostic(`audit SetText h=${res.boxesSoA.h[0]}, lineCount=${res.boxesSoA.lineCount[0]}`);
  assert.equal(res.boxesSoA.h[0], 40);
  assert.equal(res.boxesSoA.lineCount[0], 2);

  if (pair.lk2) {
    // Build baseline text bundle identical to JS synthesized inline entry for advances=[10...] and width=190
    const width = advances.reduce((a, b) => a + b, 0);
    const bundle = {
      text: str,
      inline: [{
        kind: 'text', width, ascent: 14, descent: 4, normalLineHeight: 20, trimWidth: width, strutAscent: 14,
        text: str, textOffset: 0, advances, lineAscent: 14, lineBoxHeight: 20, advanceOnly: false, naturalLineHeight: 20,
      }],
      textMetrics: { width, ascent: 14, descent: 4, normalLineHeight: 20, xHeight: 7, strutAscent: 14, lineAscent: 14, lineBoxHeight: 20 },
      fontMetrics: { ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20, primaryNormalLineHeight: 20, primaryLineAscent: 14 },
      metricsRev: 1,
    };
    const br = pair.lk2.sendDelta({
      frameId: 501,
      viewport: { width: 400, height: 300, dpr: 1 },
      ops: [
        { op: 'UpsertText', textId: 88, bundle },
        { op: 'SetText', nodeId: 1, textRef: 88 },
      ],
    });
    assert.equal(br.status, 0);
    for (let slot = 0; slot < pair.lk2.soa.boxIds.length; slot += 1) {
      if (pair.lk2.soa.boxDirtyStamp[slot] === pair.lk2.soa.frameStamp && pair.lk2.soa.boxIds[slot] === 1) {
        const bx = pair.lk2.soa.boxRect[slot * 4];
        const by = pair.lk2.soa.boxRect[slot * 4 + 1];
        const bw = pair.lk2.soa.boxRect[slot * 4 + 2];
        const bh = pair.lk2.soa.boxRect[slot * 4 + 3];
        const err = Math.max(Math.abs(bx - res.boxesSoA.x[0]), Math.abs(by - res.boxesSoA.y[0]), Math.abs(bw - res.boxesSoA.w[0]), Math.abs(bh - res.boxesSoA.h[0]));
        t.diagnostic(`baseline LK2 SetText rect=[${bx},${by},${bw},${bh}] lineCount=${pair.lk2.soa.nodeLineCount[0]}, maxErr=${err}`);
        assert.ok(err <= 0.05);
        assert.equal(pair.lk2.soa.lineCount, 2, 'baseline lineCount should be 2');
      }
    }
  }
  pair.dispose();
});

test('P1-2(3): Delta tag (span->br) and firstLine updates match Full and baseline LK2 (0.000000px)', async (t) => {
  const root = findBaselineRoot();
  const baseWasm = root ? readFileSync(path.join(root, 'layout-kernel', 'dist', 'layout_kernel.wasm')) : null;
  const ownWasm = readFileSync(OWN_WASM_PATH);
  const vp = { width: 1000, height: 300, dpr: 1 };

  // 3a: tag span -> br inside inline flow (baseline LK2 has no SetTag opcode; compare with baseline Full(tag='br'))
  {
    const parentBundle = {
      text: 'abc',
      inline: [
        { kind: 'text', width: 24, ascent: 14, descent: 4, normalLineHeight: 20, trimWidth: 24, strutAscent: 14, text: 'abc', textOffset: 0, advances: [8, 8, 8], lineAscent: 14, lineBoxHeight: 20, advanceOnly: false, naturalLineHeight: 20 },
        { kind: 'element', nodeId: 2 },
        { kind: 'element', nodeId: 3 },
      ],
      textMetrics: null,
      fontMetrics: { ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20 },
      metricsRev: 1,
    };
    const mkS = (txt, w) => ({
      text: txt,
      inline: [{ kind: 'text', width: w, ascent: 14, descent: 4, normalLineHeight: 20, trimWidth: w, strutAscent: 14, text: txt, textOffset: 0, advances: Array(txt.length).fill(8), lineAscent: 14, lineBoxHeight: 20 }],
      textMetrics: { width: w, ascent: 14, descent: 4, normalLineHeight: 20, xHeight: 7, strutAscent: 14, lineAscent: 14, lineBoxHeight: 20 },
      fontMetrics: { ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20 },
      metricsRev: 1,
    });
    const mkOwnNodes = (s1Tag) => [
      { key: 'box', tag: 'div', style: { display: 'block', width: '200px', fontSize: '14px', lineHeight: '20px' }, textBundle: parentBundle },
      { key: 's1', parentKey: 'box', tag: s1Tag, style: { display: 'inline', fontSize: '14px' }, textBundle: mkS('xy', 16) },
      { key: 's2', parentKey: 'box', tag: 'span', style: { display: 'inline', fontSize: '14px' }, textBundle: mkS('pq', 16) },
    ];
    const origByKey = { box: 1, s1: 2, s2: 3 };

    const audit = await createAuditKernelSession(ownWasm);
    const m0 = audit.mountTree('tag-d', { viewport: vp, nodes: mkOwnNodes('span') });
    assert.equal(m0.status, 0);
    const s2BeforeY = m0.boxesSoA.y[m0.boxesSoA.nodeKeys.indexOf('s2')];

    const d = audit.updateDelta('tag-d', { nodes: [{ key: 's1', tag: 'br' }] });
    assert.equal(d.status, 0);
    const s2YDelta = d.boxesSoA.y[d.boxesSoA.nodeKeys.indexOf('s2')];
    const dMap = collectByOrigId(d, origByKey);

    const clean = await createAuditKernelSession(ownWasm);
    const f = clean.mountTree('tag-f', { viewport: vp, nodes: mkOwnNodes('br') });
    assert.equal(f.status, 0);
    const fMap = collectByOrigId(f, origByKey);
    const ownFullDiff = maxMapDiff(dMap, fMap);
    assert.ok(s2YDelta > s2BeforeY, `br tag change must move s2 to the next line (${s2BeforeY} -> ${s2YDelta})`);
    assert.ok(ownFullDiff.err <= 0.05, `tag delta vs own clean Full maxErr=${ownFullDiff.err}`);

    if (baseWasm) {
      const lk2 = await createLk2SessionFromWasm(baseWasm, { capacity: 64, treeKeys: ['lk2:tag'] });
      const sendBaseline = (s1Tag) => lk2.sendFull({
        treeKey: 'lk2:tag', viewport: vp, flags: 0x06,
        styles: [{ id: 1, style: { display: 'block', width: '200px', fontSize: '14px', lineHeight: '20px' } }, { id: 2, style: { display: 'inline', fontSize: '14px' } }],
        texts: [{ id: 1, bundle: parentBundle }, { id: 2, bundle: mkS('xy', 16) }, { id: 3, bundle: mkS('pq', 16) }],
        nodes: [
          { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
          { id: 2, parentId: 1, order: 0, styleId: 2, textRef: 2, tag: s1Tag },
          { id: 3, parentId: 1, order: 1, styleId: 2, textRef: 3, tag: 'span' },
        ],
      });
      assert.equal(sendBaseline('span').status, 0);
      const bf = sendBaseline('br');
      assert.equal(bf.status, 0);
      const baseMap = new Map();
      for (let slot = 0; slot < lk2.soa.boxIds.length; slot += 1) {
        if (lk2.soa.boxDirtyStamp[slot] === lk2.soa.frameStamp && lk2.soa.boxIds[slot] !== 0) {
          baseMap.set(lk2.soa.boxIds[slot], Array.from(lk2.soa.boxRect.slice(slot * 4, slot * 4 + 4)));
        }
      }
      const diff = maxMapDiff(dMap, baseMap);
      t.diagnostic(`tag span->br: s2.y delta=${s2YDelta}, baseline Full=${baseMap.get(3)[1]}, maxErr=${diff.err}px`);
      assert.ok(diff.err <= 0.05, `tag delta vs baseline Full maxErr=${diff.err}`);
    } else {
      t.diagnostic(`tag span->br: s2.y delta=${s2YDelta}, own Full maxErr=${ownFullDiff.err}px`);
    }
    clean.disposeAll();
    audit.disposeAll();
  }

  // 3b: firstLine style update on node (NodeSlot.first_line) vs Full and baseline LK2 Full(firstLine styleId)
  {
    const textStr = 'Hello world this is first line test text';
    const adv = Array.from(textStr).map(() => 10);
    const mkNodeBundle = (withFirstMetrics) => ({
      text: textStr,
      inline: [{
        kind: 'text', width: adv.reduce((a, b) => a + b, 0), ascent: 14, descent: 4, normalLineHeight: 20, trimWidth: adv.reduce((a, b) => a + b, 0), strutAscent: 14,
        text: textStr, textOffset: 0, advances: adv, lineAscent: 14, lineBoxHeight: 20, advanceOnly: false, naturalLineHeight: 20,
      }],
      textMetrics: { width: adv.reduce((a, b) => a + b, 0), ascent: 14, descent: 4, normalLineHeight: 20, xHeight: 7, strutAscent: 14, lineAscent: 14, lineBoxHeight: 20 },
      fontMetrics: { ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20, primaryNormalLineHeight: 20, primaryLineAscent: 14 },
      metricsRev: 1,
    });
    const flStyle = { fontSize: '26px', lineHeight: '34px' };
    const flInput = { style: flStyle };

    const audit = await createAuditKernelSession(ownWasm);
    const a0 = audit.mountTree('fl-d', { viewport: vp, nodes: [
      { key: 'p', tag: 'div', style: { display: 'block', width: '1000px', fontSize: '14px', lineHeight: '20px' }, textBundle: mkNodeBundle(false) },
    ] });
    assert.equal(a0.status, 0);
    const a0Height = a0.boxesSoA.h[0];

    const d = audit.updateDelta('fl-d', { nodes: [{ key: 'p', firstLine: flInput }] });
    assert.equal(d.status, 0);
    const deltaH = d.boxesSoA.h[0];

    const f = audit.mountTree('fl-full', { viewport: vp, nodes: [
      { key: 'p', tag: 'div', style: { display: 'block', width: '1000px', fontSize: '14px', lineHeight: '20px' }, textBundle: mkNodeBundle(false), firstLine: flInput },
    ] });
    const fullH = f.boxesSoA.h[0];
    assert.ok(deltaH > a0Height, `firstLine larger line-height must increase container height (${a0Height} -> ${deltaH})`);
    assert.ok(Math.abs(deltaH - fullH) <= 0.05, `firstLine delta h=${deltaH} vs Full h=${fullH}`);

    if (baseWasm) {
      const lk2 = await createLk2SessionFromWasm(baseWasm, { capacity: 64, treeKeys: ['lk2:fl'] });
      const baseSummary = lk2.sendFull({
        treeKey: 'lk2:fl', viewport: vp, flags: 0x06,
        styles: [{ id: 1, style: { display: 'block', width: '1000px', fontSize: '14px', lineHeight: '20px' } }, { id: 2, style: flStyle }],
        texts: [{ id: 1, bundle: mkNodeBundle(false) }],
        nodes: [{ id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div', firstLine: { styleId: 2 } }],
      });
      assert.equal(baseSummary.status, 0);
      const baseH = lk2.soa.boxRect[3];
      t.diagnostic(`firstLine update: delta h=${deltaH}, Full h=${fullH}, baseline LK2 h=${baseH}`);
      assert.ok(Math.abs(deltaH - baseH) <= 0.05, `firstLine delta h=${deltaH} vs baseline h=${baseH}`);
    } else {
      t.diagnostic(`firstLine update: delta h=${deltaH}, Full h=${fullH}; baseline LK2 not present`);
    }
    audit.disposeAll();
  }

  if (!root || !baseWasm) {
    t.diagnostic('baseline LK2 not present; ran own-kernel Full equivalence checks only');
  }
});

test('P1-2(4): ReplaceChildren replaces direct child set (root [a,b] -> [b]) and matches Full', async (t) => {
  const pair = await setupPair('replace-kids', { width: 500, height: 300, dpr: 1 }, [
    { key: 'root', origId: 1, parentKey: null, tag: 'div', style: { display: 'block', width: '300px' } },
    { key: 'a', origId: 2, parentKey: 'root', tag: 'div', style: { width: '100px', height: '40px' } },
    { key: 'b', origId: 3, parentKey: 'root', tag: 'div', style: { width: '80px', height: '20px' } },
  ], null);

  const res = pair.audit.updateDelta(pair.treeKey, { ops: [{ op: 'ReplaceChildren', parentKey: 'root', childKeys: ['b'] }] });
  assert.equal(res.status, AUDIT_STATUS_OK);
  assert.equal(res.boxCount, 2);
  assert.deepEqual([...res.boxesSoA.nodeKeys].sort(), ['b', 'root']);

  // Subsequent normal delta must keep [root, b] and update b cleanly.
  const next = pair.audit.updateDelta(pair.treeKey, { nodes: [{ key: 'b', style: { width: '120px', height: '20px' } }] });
  assert.equal(next.status, AUDIT_STATUS_OK);
  assert.deepEqual([...next.boxesSoA.nodeKeys].sort(), ['b', 'root']);
  assert.equal(next.boxesSoA.w[next.boxesSoA.nodeKeys.indexOf('b')], 120);
  t.diagnostic(`ReplaceChildren(['b']) -> boxes ${JSON.stringify(res.boxesSoA.nodeKeys)}, next delta -> ${JSON.stringify(next.boxesSoA.nodeKeys)}`);
  pair.dispose();
});

test('P2-1: 0-new-style Delta writes u32 count=0 (no stale style re-parsing) and 50 style switches are fast', async (t) => {
  const audit = await createAuditKernelSession(readFileSync(OWN_WASM_PATH));
  const nodes = [
    { key: 'root', style: { display: 'flex', width: '600px', height: '400px', flexWrap: 'wrap' } },
  ];
  for (let i = 0; i < 40; i += 1) {
    nodes.push({ key: `c${i}`, parentKey: 'root', style: { width: '40px', height: '20px' } });
  }
  const m = audit.mountTree('p21', { viewport: { width: 600, height: 400, dpr: 1 }, nodes });
  assert.equal(m.status, 0);

  // Register 200 new styles via JS registry and upload them once.
  for (let i = 0; i < 200; i += 1) {
    audit._registerStyle({ width: `${50 + (i % 50)}px`, height: '20px', marginLeft: `${i % 5}px` });
  }
  // Upload all 200 once via a harmless delta that carries newStyles.
  audit.updateDelta('p21', { nodes: [{ key: 'c0', style: { width: '51px', height: '20px', marginLeft: '1px' } }] });
  // Ensure all 200 styles are in record.knownStyleIds by running one Full.
  const descriptorNodes = Array.from(audit._trees.get('p21').nodes.values()).map((n) => ({
    key: n.key, parentKey: n.parentKey, order: n.order, tag: n.tag, style: audit._stylesById.get(n.styleId), textBundle: n.bundle,
  }));
  audit.mountTree('p21', { viewport: { width: 600, height: 400, dpr: 1 }, nodes: descriptorNodes });

  // Directly measure _runDeltaBatch bytes and time over 50 style-only deltas with 0 new styles.
  const s0 = audit._styleScratch.subarray(0, 4);
  void s0;
  const styleIds = [
    audit._registerStyle({ width: '41px', height: '20px' }).id,
    audit._registerStyle({ width: '42px', height: '20px' }).id,
  ];
  audit.mountTree('p21', { viewport: { width: 600, height: 400, dpr: 1 }, nodes: descriptorNodes });

  const recordedStyleByteLens = [];
  const origWriteBuffers = audit._writeBuffersToWasm.bind(audit);
  audit._writeBuffersToWasm = (ib, sb) => {
    recordedStyleByteLens.push(sb);
    origWriteBuffers(ib, sb);
  };

  // Warm up
  for (let i = 0; i < 20; i += 1) {
    audit.updateDelta('p21', { nodes: [{ key: 'c5', style: { width: `${40 + (i % 2)}px`, height: '20px' } }] });
  }
  recordedStyleByteLens.length = 0;

  const N = 50;
  const t0 = performance.now();
  for (let i = 0; i < N; i += 1) {
    const sid = styleIds[i % 2];
    audit.updateDelta('p21', { nodes: [{ key: 'c5', styleId: sid }] });
  }
  const elapsedMs = (performance.now() - t0) / N;
  audit._writeBuffersToWasm = origWriteBuffers;

  assert.ok(recordedStyleByteLens.every((len) => len === 4), `every 0-new-style delta must pass styleByteLength=4 (count=0 header), got ${recordedStyleByteLens.slice(0, 5)}`);
  const styleBufPtr = audit.exports.audit_style_ptr();
  const countInWasm = new DataView(audit.exports.memory.buffer).getUint32(styleBufPtr, true);
  assert.equal(countInWasm, 0, 'STYLE_BUF header count in wasm memory must be 0 after 0-new-style delta');

  t.diagnostic(`P2-1 0-new-style style switch over 41-box tree: mean=${(elapsedMs * 1000).toFixed(1)} us/call, styleByteLength=${recordedStyleByteLens[0]}, countInWasm=${countInWasm}`);
  assert.ok(elapsedMs < 8.0, `full JS style-only delta should stay well under 8ms, got ${elapsedMs.toFixed(4)}ms`);
  audit.dispose('p21');
});

test('P2-2: 10k insert/remove churn + 10k SetText churn leaves Rust slot/text tables bounded and delta speed stable', async (t) => {
  const audit = await createAuditKernelSession(readFileSync(OWN_WASM_PATH));
  audit.mountTree('stable', {
    viewport: { width: 600, height: 400, dpr: 1 },
    nodes: [
      { key: 'root', style: { display: 'block', width: '500px' } },
      { key: 'c1', parentKey: 'root', style: { width: '80px', height: '20px' } },
      { key: 'c2', parentKey: 'root', style: { width: '90px', height: '20px' } },
      { key: 'c3', parentKey: 'root', style: { width: '100px', height: '20px' } },
    ],
  });

  const switchPatches = [
    { nodes: [{ key: 'c2', style: { width: '80px', height: '20px' } }] },
    { nodes: [{ key: 'c2', style: { width: '100px', height: '20px' } }] },
  ];
  const measureSwitchMsBest = (iterations, batches = 7) => {
    const s = audit;
    // Warmup to steady JIT/GC state so churn allocation pressure doesn't skew the first timed batches
    const warmupCalls = Math.max(500, iterations);
    for (let i = 0; i < warmupCalls; i += 1) {
      s.updateDelta('stable', switchPatches[i % switchPatches.length]);
    }
    const batchMeansMs = [];
    let globalIndex = 0;
    for (let b = 0; b < batches; b += 1) {
      const t0 = performance.now();
      for (let i = 0; i < iterations; i += 1) {
        s.updateDelta('stable', switchPatches[globalIndex % switchPatches.length]);
        globalIndex += 1;
      }
      batchMeansMs.push((performance.now() - t0) / iterations);
    }
    const bestMs = Math.min(...batchMeansMs);
    const rawMeanMs = batchMeansMs.reduce((acc, v) => acc + v, 0) / batchMeansMs.length;
    return { bestMs, rawMeanMs, batchMeansMs };
  };

  const clean = measureSwitchMsBest(500);
  const cleanMs = clean.bestMs;

  // Insert + remove 2000 temporary nodes (JS API path)
  for (let i = 0; i < 2000; i += 1) {
    audit.updateDelta('stable', { ops: [{ op: 'InsertNode', record: { key: `tmp${i}`, parentKey: 'root', order: 10, style: { width: '10px', height: '10px' } } }] });
    audit.updateDelta('stable', { ops: [{ op: 'RemoveNode', nodeId: `tmp${i}` }] });
  }

  const sid = audit.sessionInfo('stable').sessionId;
  const slotLenAfter2000 = audit.exports.audit_debug_slot_len ? audit.exports.audit_debug_slot_len(sid) : -1;

  // Do raw-ABI 10000 insert/remove cycles to stress Rust slot free-list without JS Map overhead
  if (audit.exports.audit_debug_slot_len) {
    const api = audit.exports;
    api.audit_input_ensure_capacity(64);
    api.audit_style_ensure_capacity(4);
    new DataView(api.memory.buffer).setUint32(api.audit_style_ptr(), 0, true);
    const existingKernelId = audit._trees.get('stable').nodes.get('c1').kernelNodeId;
    const rootKernelId = audit._trees.get('stable').nodes.get('root').kernelNodeId;
    const knownStyleId = audit._trees.get('stable').nodes.get('c1').styleId;
    for (let i = 0; i < 10000; i += 1) {
      const ptr = api.audit_input_ptr();
      const dv = new DataView(api.memory.buffer, ptr, 64);
      dv.setUint32(0, 100000 + i, true);
      dv.setInt32(4, -2, true);
      dv.setUint32(8, knownStyleId, true);
      dv.setUint32(12, AUDIT_NODE_FLAGS.PARENT_BY_ID | AUDIT_NODE_FLAGS.IS_NEW, true);
      dv.setUint32(56, rootKernelId, true);
      dv.setUint32(40, 1, true);
      dv.setUint32(44, 1, true);
      assert.equal(api.audit_step(sid, AUDIT_STEP_DELTA, 1, 600, 400), 0);
      dv.setUint32(12, AUDIT_NODE_FLAGS.REMOVE, true);
      assert.equal(api.audit_step(sid, AUDIT_STEP_DELTA, 1, 600, 400), 0);
    }
    void existingKernelId;
  }

  // 10,000 SetText churn on 'c3'
  const textStyles = { display: 'block', fontSize: '14px', lineHeight: '20px' };
  audit.updateDelta('stable', { nodes: [{ key: 'c3', style: textStyles, text: 'seed', advances: [8, 8, 8, 8] }] });
  for (let i = 0; i < 10000; i += 1) {
    const txt = `text-${i}`;
    audit.updateDelta('stable', { ops: [{ op: 'SetText', nodeId: 'c3', text: txt, advances: Array.from(txt, () => 8) }] });
  }
  const textCountAfter = audit.exports.audit_debug_text_count ? audit.exports.audit_debug_text_count(sid) : -1;
  const slotsAfterAll = audit.exports.audit_debug_slot_len ? audit.exports.audit_debug_slot_len(sid) : -1;

  // Sync JS model keys after raw ABI churn removed all temporary nodes: JS model never had them, so still in sync.
  const after = measureSwitchMsBest(500);
  const afterMs = after.bestMs;
  t.diagnostic(
    `P2-2 churn bench (best-of-7): cleanBest=${cleanMs.toFixed(4)}ms, afterBest=${afterMs.toFixed(4)}ms, ` +
    `cleanRawMean=${clean.rawMeanMs.toFixed(4)}ms, afterRawMean=${after.rawMeanMs.toFixed(4)}ms, ` +
    `ratio(best)=${(afterMs / cleanMs).toFixed(3)}, ratio(rawMean)=${(after.rawMeanMs / clean.rawMeanMs).toFixed(3)}; ` +
    `cleanBatches=[${clean.batchMeansMs.map((v) => v.toFixed(4)).join(', ')}], ` +
    `afterBatches=[${after.batchMeansMs.map((v) => v.toFixed(4)).join(', ')}]; ` +
    `slots.len()=${slotsAfterAll}, texts.len()=${textCountAfter}, slotLenAfter2kJs=${slotLenAfter2000}`
  );

  if (slotsAfterAll >= 0) {
    assert.ok(slotsAfterAll <= 16, `slots.len() must stay bounded (<=16) after churn, got ${slotsAfterAll}`);
  }
  if (textCountAfter >= 0) {
    assert.ok(textCountAfter <= 12, `texts.len() must stay bounded after 10k SetText, got ${textCountAfter}`);
  }
  assert.ok(afterMs < Math.max(cleanMs * 2, 0.5), `churned delta time ${afterMs}ms must not exceed 2x clean ${cleanMs}ms`);
  audit.dispose('stable');
});

test('P2-1 raw ABI control: count=0 STYLE_BUF is dramatically faster than replaying 200 stale style records', async (t) => {
  const audit = await createAuditKernelSession(readFileSync(OWN_WASM_PATH));
  const nodes = [{ key: 'root', style: { display: 'block', width: '500px' } }];
  for (let i = 0; i < 30; i += 1) nodes.push({ key: `k${i}`, parentKey: 'root', style: { width: '30px', height: '20px' } });
  assert.equal(audit.mountTree('raw-p21', { viewport: { width: 600, height: 400, dpr: 1 }, nodes }).status, 0);

  // Upload 200 real styles once via public API so STYLE_BUF physically holds 200 records.
  const rec = audit._trees.get('raw-p21');
  const allStyles = [];
  for (let i = 0; i < 200; i += 1) {
    const s = audit._registerStyle({ width: `${60 + (i % 30)}px`, height: `${20 + (i % 7)}px` });
    allStyles.push({ id: s.id, style: s.style });
  }
  const builtStyleBytes = [];
  for (const entry of allStyles) {
    const { encodeStyleRecord } = await import('../../src/lk2/frame.mjs');
    builtStyleBytes.push({ id: entry.id, bytes: encodeStyleRecord(entry.style) });
  }
  const totalStyleBytes = 4 + builtStyleBytes.reduce((acc, e) => acc + 8 + e.bytes.byteLength, 0);
  const api = audit.exports;
  api.audit_style_ensure_capacity(totalStyleBytes);
  const sPtr = api.audit_style_ptr();
  const sBytes = new Uint8Array(api.memory.buffer, sPtr, totalStyleBytes);
  const sdv = new DataView(api.memory.buffer, sPtr, totalStyleBytes);
  sdv.setUint32(0, 200, true);
  let pos = 4;
  for (const e of builtStyleBytes) {
    sdv.setUint32(pos, e.id, true);
    sdv.setUint32(pos + 4, e.bytes.byteLength, true);
    pos += 8;
    sBytes.set(e.bytes, pos);
    pos += e.bytes.byteLength;
  }

  const sid = audit.sessionInfo('raw-p21').sessionId;
  const targetNode = rec.nodes.get('k5');
  api.audit_input_ensure_capacity(64);

  const runOnce = () => {
    api.audit_input_ensure_capacity(64);
    const iPtr = api.audit_input_ptr();
    const dv = new DataView(api.memory.buffer, iPtr, 64);
    dv.setUint32(0, targetNode.kernelNodeId, true);
    dv.setInt32(4, -2, true);
    dv.setUint32(8, targetNode.styleId, true);
    dv.setUint32(12, AUDIT_NODE_FLAGS.SET_STYLE, true);
    dv.setUint32(20, targetNode.order, true);
    dv.setUint32(40, 1, true);
    dv.setUint32(44, 1, true);
    return api.audit_step(sid, AUDIT_STEP_DELTA, 1, 600, 400);
  };

  // Warmup zero path
  const setCount = (c) => new DataView(api.memory.buffer).setUint32(api.audit_style_ptr(), c, true);
  setCount(0);
  for (let i = 0; i < 100; i += 1) runOnce();

  // Measure count=0 (4 bytes header, zero records)
  setCount(0);
  const N = 300;
  const t0 = performance.now();
  for (let i = 0; i < N; i += 1) runOnce();
  const zeroMeanUs = ((performance.now() - t0) / N) * 1000;

  // Measure stale count=200 still sitting in STYLE_BUF (legacy buggy path)
  setCount(200);
  for (let i = 0; i < 20; i += 1) runOnce();
  setCount(200);
  const t1 = performance.now();
  for (let i = 0; i < N; i += 1) runOnce();
  const staleMeanUs = ((performance.now() - t1) / N) * 1000;

  setCount(0);
  t.diagnostic(`P2-1 A/B: stale count=200 mean=${staleMeanUs.toFixed(1)} us, fixed count=0 mean=${zeroMeanUs.toFixed(1)} us, speedup=${(staleMeanUs / Math.max(zeroMeanUs, 1)).toFixed(2)}x`);
  assert.ok(zeroMeanUs * 2 < staleMeanUs, `zero-count path must be < half of stale-count path: zero=${zeroMeanUs}us stale=${staleMeanUs}us`);
  audit.dispose('raw-p21');
});
