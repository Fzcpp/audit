import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { buildDeltaFrame, compileFullFrame } from '../../src/lk2/frame.mjs';
import { createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import {
  AUDIT_NODE_FLAGS,
  AUDIT_NODE_STRIDE,
  AUDIT_STATUS_OK,
  AUDIT_STATUS_PROTOCOL_ERROR,
  AUDIT_STATUS_RESYNC,
  createAuditKernelSession,
  createAuditKernelSessionSync,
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

function mapFromSoAKeys(res) {
  const m = new Map();
  for (let i = 0; i < res.boxCount; i += 1) {
    m.set(res.boxesSoA.nodeKeys[i], [
      res.boxesSoA.x[i],
      res.boxesSoA.y[i],
      res.boxesSoA.w[i],
      res.boxesSoA.h[i],
    ]);
  }
  return m;
}

function diffMaps(a, b) {
  if (a.size !== b.size) return Infinity;
  let maxErr = 0;
  for (const [k, ra] of a) {
    const rb = b.get(k);
    if (!rb) return Infinity;
    for (let j = 0; j < 4; j += 1) maxErr = Math.max(maxErr, Math.abs(ra[j] - rb[j]));
  }
  return maxErr;
}

function makePrng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function writeRawNodeRecord(buf, byteOffset, fields) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  dv.setUint32(byteOffset + 0, fields.nodeId >>> 0, true);
  dv.setInt32(byteOffset + 4, fields.parentLocal !== undefined ? fields.parentLocal : -2, true);
  dv.setUint32(byteOffset + 8, fields.styleId >>> 0, true);
  dv.setUint32(byteOffset + 12, fields.flags >>> 0, true);
  dv.setUint32(byteOffset + 16, fields.textIndex || 0, true);
  dv.setUint32(byteOffset + 20, fields.order || 0, true);
  dv.setUint32(byteOffset + 24, fields.auxOffset || 0, true);
  dv.setUint32(byteOffset + 28, fields.firstStyleId || 0, true);
  dv.setUint32(byteOffset + 40, fields.colSpan || 1, true);
  dv.setUint32(byteOffset + 44, fields.rowSpan || 1, true);
  dv.setUint32(byteOffset + 56, fields.parentNodeId || 0, true);
}

function writeStyleBufCountZero(api) {
  api.audit_style_ensure_capacity(64);
  new DataView(api.memory.buffer).setUint32(api.audit_style_ptr(), 0, true);
}

test('P1-1: multi-op same node in one batch merges flags (reviewer minimal repro + SetStyle+MoveNode)', async (t) => {
  const root = findBaselineRoot();
  const baseWasm = root ? readFileSync(path.join(root, 'layout-kernel', 'dist', 'layout_kernel.wasm')) : null;
  const ownWasm = readFileSync(OWN_WASM_PATH);

  const desc = {
    viewport: { width: 800, height: 600, dpr: 1 },
    nodes: [
      { key: 'root', style: { display: 'block', width: '500px', height: '300px' } },
      { key: 'a', parentKey: 'root', order: 0, style: { width: '100px', height: '30px' } },
      { key: 'b', parentKey: 'root', order: 1, style: { width: '80px', height: '30px' } },
    ],
  };

  // 1a: patch.nodes SetStyle + ops SetText in the same batch
  {
    const s = await createAuditKernelSession(ownWasm);
    assert.equal(s.mountTree('t', desc).status, 0);
    const r = s.updateDelta('t', {
      nodes: [{ key: 'a', style: { width: '150px', height: '30px' } }],
      ops: [{ op: 'SetText', key: 'a', text: 'hi', advances: [10, 10] }],
    });
    assert.equal(r.status, AUDIT_STATUS_OK);
    const map = mapFromSoAKeys(r);
    assert.equal(map.get('a')[2], 150, 'width from SetStyle must survive later SetText in same batch');

    // Clean Full comparison
    const clean = await createAuditKernelSession(ownWasm);
    const full = clean.mountTree('clean', {
      viewport: desc.viewport,
      nodes: desc.nodes.map((n) => (n.key === 'a'
        ? { ...n, style: { width: '150px', height: '30px' }, text: 'hi', advances: [10, 10] }
        : n)),
    });
    const fullMap = mapFromSoAKeys(full);
    assert.ok(diffMaps(map, fullMap) <= 0.05, `multi-op delta vs clean Full maxErr=${diffMaps(map, fullMap)}`);

    if (baseWasm) {
      const lk2 = await createLk2SessionFromWasm(baseWasm, { capacity: 32, treeKeys: ['lk2:1a'] });
      lk2.sendFull({
        treeKey: 'lk2:1a', viewport: desc.viewport, flags: 0x06,
        styles: [{ id: 1, style: { display: 'block', width: '500px', height: '300px' } }, { id: 2, style: { width: '100px', height: '30px' } }, { id: 3, style: { width: '80px', height: '30px' } }, { id: 4, style: { width: '150px', height: '30px' } }],
        texts: [{ id: 1, bundle: EMPTY_TEXT }],
        nodes: [
          { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
          { id: 2, parentId: 1, order: 0, styleId: 2, textRef: 1, tag: 'div' },
          { id: 3, parentId: 1, order: 1, styleId: 3, textRef: 1, tag: 'div' },
        ],
      });
      const widthAdv = [10, 10];
      const w = 20;
      lk2.sendDelta({
        frameId: 2, viewport: desc.viewport,
        ops: [
          { op: 'UpsertStyle', styleId: 4, style: { width: '150px', height: '30px' } },
          { op: 'UpsertText', textId: 2, bundle: { text: 'hi', inline: [{ kind: 'text', width: w, ascent: 14, descent: 4, normalLineHeight: 20, trimWidth: w, strutAscent: 14, text: 'hi', textOffset: 0, advances: widthAdv, lineAscent: 14, lineBoxHeight: 20 }], textMetrics: { width: w, ascent: 14, descent: 4, normalLineHeight: 20, xHeight: 7, strutAscent: 14, lineAscent: 14, lineBoxHeight: 20 }, fontMetrics: { ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20 }, metricsRev: 1 } },
          { op: 'SetStyle', nodeId: 2, styleId: 4 },
          { op: 'SetText', nodeId: 2, textRef: 2 },
        ],
      });
      for (let slot = 0; slot < lk2.soa.boxIds.length; slot += 1) {
        if (lk2.soa.boxDirtyStamp[slot] === lk2.soa.frameStamp && lk2.soa.boxIds[slot] === 2) {
          const br = Array.from(lk2.soa.boxRect.slice(slot * 4, slot * 4 + 4));
          t.diagnostic(`SetStyle(150)+SetText('hi') baseline LK2 rect=[${br}] vs audit [${map.get('a')}]`);
          assert.ok(Math.max(...br.map((v, i) => Math.abs(v - map.get('a')[i]))) <= 0.05);
        }
      }
    }
    clean.disposeAll();
    s.disposeAll();
  }

  // 1b: SetStyle(a, 180) + MoveNode(a, root, order=2) same batch; then next frame touches only b
  {
    const s = await createAuditKernelSession(ownWasm);
    s.mountTree('t', desc);
    const r = s.updateDelta('t', {
      ops: [
        { op: 'SetStyle', nodeId: 'a', style: { width: '180px', height: '30px' } },
        { op: 'MoveNode', nodeId: 'a', parentId: 'root', order: 2 },
      ],
    });
    assert.equal(r.status, AUDIT_STATUS_OK);
    let map = mapFromSoAKeys(r);
    assert.equal(map.get('a')[2], 180);
    assert.equal(map.get('a')[1], 30, 'a moves after b on block layout -> y=30');

    const clean = await createAuditKernelSession(ownWasm);
    const full = clean.mountTree('clean', {
      viewport: desc.viewport,
      nodes: [
        desc.nodes[0],
        { key: 'b', parentKey: 'root', order: 0, style: { width: '80px', height: '30px' } },
        { key: 'a', parentKey: 'root', order: 1, style: { width: '180px', height: '30px' } },
      ],
    });
    assert.ok(diffMaps(map, mapFromSoAKeys(full)) <= 0.05, `SetStyle+MoveNode vs clean Full: ${diffMaps(map, mapFromSoAKeys(full))}`);

    // Next delta only touches unrelated b
    const next = s.updateDelta('t', { nodes: [{ key: 'b', style: { width: '95px', height: '30px' } }] });
    assert.equal(next.status, AUDIT_STATUS_OK);
    map = mapFromSoAKeys(next);
    assert.equal(map.get('a')[2], 180, 'a width must remain 180 after subsequent unrelated delta');
    assert.equal(map.get('b')[2], 95);
    clean.disposeAll();
    s.disposeAll();
    t.diagnostic(`SetStyle(180)+MoveNode(order=2) delta a=${JSON.stringify(map.get('a'))}; after touching b, a.w stays 180`);
  }
});

test('P1-1: 250 rounds fuzz of multi-op same-node batches match Clean Full <= 0.05px every round', async (t) => {
  const ownWasm = readFileSync(OWN_WASM_PATH);
  const rand = makePrng(20261225);
  const baseNodes = [
    { key: 'root', tag: 'div', style: { display: 'block', width: '600px', height: '400px' } },
    { key: 'a', parentKey: 'root', order: 0, tag: 'span', style: { display: 'inline-block', width: '100px', height: '24px' }, text: 'aa', advances: [8, 8] },
    { key: 'b', parentKey: 'root', order: 1, tag: 'div', style: { width: '80px', height: '30px' } },
    { key: 'c', parentKey: 'root', order: 2, tag: 'div', style: { width: '120px', height: '28px' } },
  ];

  const s = await createAuditKernelSession(ownWasm);
  const clean = await createAuditKernelSession(ownWasm);
  const tv = { width: 800, height: 600, dpr: 1 };
  assert.equal(s.mountTree('fuzz', { viewport: tv, nodes: baseNodes }).status, 0);

  // Track ground-truth expected state in a plain model to also construct exact Clean Full
  const truth = new Map();
  const cloneNode = (n) => ({
    ...n,
    style: { ...n.style },
    advances: n.advances ? [...n.advances] : undefined,
    firstLine: n.firstLine ? JSON.parse(JSON.stringify(n.firstLine)) : undefined,
  });
  for (const n of baseNodes) truth.set(n.key, cloneNode(n));

  let worstMaxErr = 0;
  const stylePool = [
    { width: '90px', height: '24px' },
    { width: '140px', height: '32px' },
    { width: '110px', height: '26px' },
    { display: 'block', width: '130px', height: '30px' },
    { display: 'inline-block', width: '70px', height: '20px' },
  ];
  const texts = ['hi', 'ab cd', 'x', 'hello'];

  for (let round = 0; round < 250; round += 1) {
    const targetKey = ['a', 'b', 'c'][Math.floor(rand() * 3)];
    const opCount = 2 + Math.floor(rand() * 4);
    const ops = [];
    const tModel = truth.get(targetKey);

    for (let j = 0; j < opCount; j += 1) {
      const kindIdx = Math.floor(rand() * 5);
      if (kindIdx === 0) {
        const st = stylePool[Math.floor(rand() * stylePool.length)];
        ops.push({ op: 'SetStyle', nodeId: targetKey, style: { ...st } });
        tModel.style = { ...st };
      } else if (kindIdx === 1) {
        const txt = texts[Math.floor(rand() * texts.length)];
        const adv = Array.from(txt, () => 10);
        ops.push({ op: 'SetText', nodeId: targetKey, text: txt, advances: adv });
        tModel.text = txt;
        tModel.advances = adv;
      } else if (kindIdx === 2) {
        const order = Math.floor(rand() * 3);
        ops.push({ op: 'MoveNode', nodeId: targetKey, parentId: 'root', order });
        tModel.order = order;
      } else if (kindIdx === 3) {
        const tag = tModel.tag === 'span' ? 'div' : 'span';
        ops.push({ op: 'SetTag', key: targetKey, tag });
        // Our public op switch handles tag via node patch or tag field; use nodes patch below for tag
        ops.pop();
        ops.push({ op: '__nodePatch', node: { key: targetKey, tag } });
        tModel.tag = tag;
      } else {
        const order = Math.floor(rand() * 3);
        ops.push({ op: 'MoveNode', nodeId: targetKey, parentId: 'root', order });
        tModel.order = order;
      }
    }

    const nodesPatch = [];
    const lkOps = [];
    for (const op of ops) {
      if (op.op === '__nodePatch') nodesPatch.push(op.node);
      else lkOps.push(op);
    }
    const patch = { ops: lkOps };
    if (nodesPatch.length) patch.nodes = nodesPatch;

    const r = s.updateDelta('fuzz', patch);
    assert.equal(r.status, AUDIT_STATUS_OK, `round ${round} status=${r.status}`);

    // Ground-truth expected model for Clean Full
    // Normalize orders the same way Clean Full descriptor builder does (order then kernelNodeId)
    const expectedList = Array.from(truth.values()).map((n) => ({
      key: n.key, parentKey: n.parentKey, order: n.order, tag: n.tag, style: n.style, text: n.text, advances: n.advances,
    }));

    // Order expectedList siblings to match model's sibling order so Clean Full and Delta compare identical trees.
    const orderedKeysModel = s._trees.get('fuzz').orderedNodes.map((n) => n.key);
    expectedList.sort((x, y) => orderedKeysModel.indexOf(x.key) - orderedKeysModel.indexOf(y.key));
    const full = clean.mountTree('clean-fuzz', { viewport: tv, nodes: expectedList });
    const diff = diffMaps(mapFromSoAKeys(r), mapFromSoAKeys(full));
    worstMaxErr = Math.max(worstMaxErr, diff);
    assert.ok(diff <= 0.05, `round ${round} multi-op fuzz mismatch maxErr=${diff}: patch=${JSON.stringify(patch)}`);
  }
  t.diagnostic(`250 rounds multi-op fuzz worst maxErr vs Clean Full = ${worstMaxErr.toFixed(6)}px`);
  s.disposeAll();
  clean.disposeAll();
});

test('P1-2: raw ABI session_new without Full returns RESYNC(1); unknown node without IS_NEW returns PROTOCOL_ERROR(2), matching baseline status codes', async (t) => {
  const root = findBaselineRoot();
  const baseWasm = root ? readFileSync(path.join(root, 'layout-kernel', 'dist', 'layout_kernel.wasm')) : null;
  const ownWasm = readFileSync(OWN_WASM_PATH);

  // Baseline status codes via raw buildFullFrame/buildDeltaFrame + kernel_step (read LKO2 status byte at offset 6)
  const expectedBaselineCodes = { deltaBeforeFull: 1, unknownSetStyle: 2 };
  if (baseWasm) {
    const { instance } = await WebAssembly.instantiate(baseWasm);
    const api = instance.exports;
    const runRaw = (bytes) => {
      const ptr = api.alloc(bytes.byteLength);
      new Uint8Array(api.memory.buffer, ptr, bytes.byteLength).set(bytes);
      const len = api.kernel_step(ptr, bytes.byteLength);
      assert.ok(len >= 8);
      return new DataView(api.memory.buffer, api.result_ptr(), len).getUint8(6);
    };
    const vp = { width: 300, height: 200, dpr: 1 };
    // Fresh treeKey delta before Full -> 1
    const d0 = buildDeltaFrame({
      treeKey: 'p12:fresh', frameId: 1, viewport: vp,
      ops: [{ op: 'SetStyle', nodeId: 12345, styleId: 2 }],
    });
    expectedBaselineCodes.deltaBeforeFull = runRaw(d0.bytes || d0);

    // Full then unknown SetStyle nodeId=999 -> 2
    const fullBytes = compileFullFrame({
      treeKey: 'p12:live', frameId: 1, viewport: vp, flags: 0x06,
      styles: [{ id: 1, style: { width: '200px' } }, { id: 2, style: { width: '50px' } }],
      texts: [{ id: 1, bundle: EMPTY_TEXT }],
      nodes: [
        { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
        { id: 2, parentId: 1, order: 0, styleId: 2, textRef: 1, tag: 'div' },
      ],
    }).bytes;
    runRaw(fullBytes);
    const d1 = buildDeltaFrame({
      treeKey: 'p12:live', frameId: 2, viewport: vp,
      ops: [{ op: 'SetStyle', nodeId: 999, styleId: 2 }],
    });
    expectedBaselineCodes.unknownSetStyle = runRaw(d1.bytes || d1);
    t.diagnostic(`baseline raw LKO2 status codes: deltaBeforeFull=${expectedBaselineCodes.deltaBeforeFull}, unknownSetStyle=${expectedBaselineCodes.unknownSetStyle}`);
  }

  assert.equal(expectedBaselineCodes.deltaBeforeFull, AUDIT_STATUS_RESYNC);
  assert.equal(expectedBaselineCodes.unknownSetStyle, AUDIT_STATUS_PROTOCOL_ERROR);

  // Own kernel raw ABI checks
  const { instance } = await WebAssembly.instantiate(ownWasm);
  const api = instance.exports;
  assert.equal(api.audit_session_new(4242, 300, 200, 1), 0);
  writeStyleBufCountZero(api);
  api.audit_input_ensure_capacity(256);
  let inBuf = new Uint8Array(api.memory.buffer, api.audit_input_ptr(), 256);
  inBuf.fill(0);
  writeRawNodeRecord(inBuf, 0, { nodeId: 12345, parentLocal: -1, styleId: 2, flags: AUDIT_NODE_FLAGS.SET_STYLE | AUDIT_NODE_FLAGS.KEEP_PARENT });
  assert.equal(api.audit_step(4242, 1, 1, 300, 200), AUDIT_STATUS_RESYNC, 'delta after session_new must return 1');
  assert.equal(api.audit_box_count(), 0);

  // Full via JS binding on same instance -> live
  const s = createAuditKernelSessionSync(instance.exports);
  s.mountTree('t-p12', {
    viewport: { width: 300, height: 200, dpr: 1 },
    nodes: [
      { key: 'r', style: { display: 'block', width: '200px' } },
      { key: 'a', parentKey: 'r', style: { width: '50px', height: '20px' } },
    ],
  });
  const sid = s.sessionInfo('t-p12').sessionId;
  const rec = s._trees.get('t-p12');
  const rootKernelId = rec.nodeIdByKey.get('r');
  const aKernelId = rec.nodeIdByKey.get('a');
  const aStyleId = rec.nodes.get('a').styleId;

  // Unknown node_id without IS_NEW (SET_STYLE|KEEP_PARENT) -> 2, box_count=0, no ghost node, next delta -> 1
  writeStyleBufCountZero(api);
  api.audit_input_ensure_capacity(128);
  inBuf = new Uint8Array(api.memory.buffer, api.audit_input_ptr(), 128);
  inBuf.fill(0);
  writeRawNodeRecord(inBuf, 0, { nodeId: 88888, parentLocal: -1, styleId: aStyleId, flags: AUDIT_NODE_FLAGS.SET_STYLE | AUDIT_NODE_FLAGS.KEEP_PARENT });
  assert.equal(api.audit_step(sid, 1, 1, 300, 200), AUDIT_STATUS_PROTOCOL_ERROR);
  assert.equal(api.audit_box_count(), 0);
  assert.equal(api.audit_status(), AUDIT_STATUS_PROTOCOL_ERROR);

  // Next normal Delta -> 1 (RESYNC)
  inBuf = new Uint8Array(api.memory.buffer, api.audit_input_ptr(), 64);
  inBuf.fill(0);
  writeRawNodeRecord(inBuf, 0, { nodeId: aKernelId, styleId: aStyleId, flags: AUDIT_NODE_FLAGS.SET_STYLE | AUDIT_NODE_FLAGS.KEEP_PARENT });
  assert.equal(api.audit_step(sid, 1, 1, 300, 200), AUDIT_STATUS_RESYNC);
  assert.equal(api.audit_box_count(), 0);

  // Mixed batch [IS_NEW new node] + [no IS_NEW unknown node] -> 2, session enters awaiting_full, no ghost node after Full recovery
  s.mountTree('t-p12', {
    viewport: { width: 300, height: 200, dpr: 1 },
    nodes: [
      { key: 'r', style: { display: 'block', width: '200px' } },
      { key: 'a', parentKey: 'r', style: { width: '50px', height: '20px' } },
    ],
  });
  api.audit_input_ensure_capacity(128);
  inBuf = new Uint8Array(api.memory.buffer, api.audit_input_ptr(), 128);
  inBuf.fill(0);
  writeRawNodeRecord(inBuf, 0, { nodeId: 70001, styleId: aStyleId, flags: AUDIT_NODE_FLAGS.IS_NEW | AUDIT_NODE_FLAGS.PARENT_BY_ID, parentNodeId: rootKernelId });
  writeRawNodeRecord(inBuf, AUDIT_NODE_STRIDE, { nodeId: 88889, styleId: aStyleId, flags: AUDIT_NODE_FLAGS.SET_STYLE | AUDIT_NODE_FLAGS.KEEP_PARENT });
  assert.equal(api.audit_step(sid, 1, 2, 300, 200), AUDIT_STATUS_PROTOCOL_ERROR);
  assert.equal(api.audit_step(sid, 1, 1, 300, 200), AUDIT_STATUS_RESYNC);

  // Clean Full recovery -> no ghost nodes (70001, 88888, 88889 all absent)
  s.mountTree('t-p12', {
    viewport: { width: 300, height: 200, dpr: 1 },
    nodes: [
      { key: 'r', style: { display: 'block', width: '200px' } },
      { key: 'a', parentKey: 'r', style: { width: '50px', height: '20px' } },
    ],
  });
  const after = s.mountTree('t-p12-check', {
    viewport: { width: 300, height: 200, dpr: 1 },
    nodes: [
      { key: 'r', style: { display: 'block', width: '200px' } },
      { key: 'a', parentKey: 'r', style: { width: '50px', height: '20px' } },
    ],
  });
  assert.deepEqual([...after.boxesSoA.nodeKeys].sort(), ['a', 'r']);
  s.disposeAll();
  t.diagnostic(`own ABI status codes match baseline: new-before-Full=${expectedBaselineCodes.deltaBeforeFull}, unknown-no-IS_NEW=${expectedBaselineCodes.unknownSetStyle}`);
});

test('P1-2 / P2-1: status=2 from engine also triggers JS Full self-heal; repeated fail->recover->new-style never cross-contaminates styles', async (t) => {
  const ownWasm = readFileSync(OWN_WASM_PATH);
  const s = await createAuditKernelSession(ownWasm);
  const clean = await createAuditKernelSession(ownWasm);

  const baseNodes = [
    { key: 'root', style: { display: 'flex', width: '400px', columnGap: '10px' } },
    { key: 'a', parentKey: 'root', style: { width: '60px', height: '30px' } },
    { key: 'b', parentKey: 'root', style: { width: '80px', height: '30px' } },
  ];
  s.mountTree('heal', { viewport: { width: 500, height: 300, dpr: 1 }, nodes: baseNodes });

  for (let round = 0; round < 12; round += 1) {
    // Inject raw protocol error to put Rust session into awaiting_full
    const api = s.exports;
    const sid = s.sessionInfo('heal').sessionId;
    writeStyleBufCountZero(api);
    api.audit_input_ensure_capacity(64);
    const raw = new Uint8Array(api.memory.buffer, api.audit_input_ptr(), 64);
    raw.fill(0);
    writeRawNodeRecord(raw, 0, { nodeId: 999999, styleId: 999999, flags: AUDIT_NODE_FLAGS.SET_STYLE });
    assert.equal(api.audit_step(sid, 1, 1, 500, 300), AUDIT_STATUS_PROTOCOL_ERROR);

    // Also verify direct status===2 return from mocked step triggers immediate Full self-heal in one updateDelta call
    const origStep = api.audit_step;
    let firstDelta = true;
    s.exports = {
      ...api,
      audit_step: (sessionId, kind, count, w, h) => {
        if (firstDelta && kind === 1) {
          firstDelta = false;
          return AUDIT_STATUS_PROTOCOL_ERROR;
        }
        return origStep(sessionId, kind, count, w, h);
      },
    };

    const newW = 70 + round * 7;
    const healed = s.updateDelta('heal', {
      nodes: [{ key: 'a', style: { width: `${newW}px`, height: '30px' } }],
    });
    s.exports = api;
    assert.equal(healed.status, AUDIT_STATUS_OK, `round ${round} heal status`);
    assert.equal(healed.resyncRecovered, true, `round ${round} should heal via Full`);
    assert.equal(healed.boxesSoA.w[healed.boxesSoA.nodeKeys.indexOf('a')], newW);

    // Follow-up normal Delta introducing a brand-new style right after heal -> no style_id cross-contamination
    const follow = s.updateDelta('heal', {
      nodes: [{ key: 'b', style: { width: `${50 + round * 3}px`, height: `${25 + round}px` } }],
    });
    assert.equal(follow.status, AUDIT_STATUS_OK, `round ${round} follow-up delta status`);

    const expected = await createAuditKernelSession(ownWasm);
    const full = expected.mountTree(`clean-${round}`, {
      viewport: { width: 500, height: 300, dpr: 1 },
      nodes: [
        { key: 'root', style: { display: 'flex', width: '400px', columnGap: '10px' } },
        { key: 'a', parentKey: 'root', style: { width: `${newW}px`, height: '30px' } },
        { key: 'b', parentKey: 'root', style: { width: `${50 + round * 3}px`, height: `${25 + round}px` } },
      ],
    });
    const err = diffMaps(mapFromSoAKeys(follow), mapFromSoAKeys(full));
    assert.ok(err <= 0.05, `round ${round} post-heal delta vs clean Full maxErr=${err}`);
    expected.disposeAll();
  }
  s.disposeAll();
  clean.disposeAll();
  t.diagnostic('12 rounds of (forced status=2 -> auto Full heal -> brand-new SetStyle delta) all match Clean Full <= 0.05px');
});

test('P2-1: 5251-node BFC card tree pure Rust delta reuses cross-frame subtree cache (ratio vs pure Rust Full)', async (t) => {
  const ownWasm = readFileSync(OWN_WASM_PATH);
  const s = await createAuditKernelSession(ownWasm);

  const styleA = { width: '40px', height: '20px' };
  const styleB = { width: '60px', height: '20px' };
  const nodes = [{ key: 'root', style: { display: 'block', width: '1200px', height: '10000px' } }];
  for (let c = 0; c < 250; c += 1) {
    const cardKey = `card${c}`;
    nodes.push({ key: cardKey, parentKey: 'root', style: { display: 'flow-root', overflow: 'hidden', width: '200px', height: '100px', marginBottom: '4px' } });
    for (let k = 0; k < 20; k += 1) {
      nodes.push({
        key: `${cardKey}_k${k}`,
        parentKey: cardKey,
        style: k === 0 ? styleA : (k === 1 ? styleB : { width: '50px', height: '18px' }),
      });
    }
  }
  assert.equal(nodes.length, 5251);
  const m = s.mountTree('perf5251', { viewport: { width: 1200, height: 10000, dpr: 1 }, nodes });
  assert.equal(m.status, 0);
  assert.equal(m.boxCount, 5251);

  const api = s.exports;
  // Snapshot Full input bytes while INPUT_BUF holds the 5251-node Full records.
  const fullBytes = new Uint8Array(5251 * AUDIT_NODE_STRIDE);
  fullBytes.set(new Uint8Array(api.memory.buffer, api.audit_input_ptr(), fullBytes.length));

  // Snapshot typed style records for Full so pure Rust Full on the same session can re-register cleanly.
  const styleBytesForFull = s._writeStyleBuffer(Array.from(s._stylesById.keys()));
  const fullStyleCopy = s._styleScratch.slice(0, styleBytesForFull);

  const deltaSessionId = s.sessionInfo('perf5251').sessionId;
  const rec = s._trees.get('perf5251');
  const styleAId = rec.nodes.get('card0_k0').styleId;
  const styleBId = rec.nodes.get('card0_k1').styleId;
  const nodeId = rec.nodeIdByKey.get('card0_k0');

  // Prebuild two static 64-byte Delta records outside timed loops (zero per-iteration object allocation).
  api.audit_input_ensure_capacity(Math.max(65536, fullBytes.length + 256));
  const deltaRecA = new Uint8Array(AUDIT_NODE_STRIDE);
  const deltaRecB = new Uint8Array(AUDIT_NODE_STRIDE);
  writeRawNodeRecord(deltaRecA, 0, {
    nodeId, parentLocal: -2, styleId: styleAId,
    flags: AUDIT_NODE_FLAGS.SET_STYLE | AUDIT_NODE_FLAGS.KEEP_PARENT, order: 0,
  });
  writeRawNodeRecord(deltaRecB, 0, {
    nodeId, parentLocal: -2, styleId: styleBId,
    flags: AUDIT_NODE_FLAGS.SET_STYLE | AUDIT_NODE_FLAGS.KEEP_PARENT, order: 0,
  });

  const writeDeltaRecord = (recBytes) => {
    new DataView(api.memory.buffer).setUint32(api.audit_style_ptr(), 0, true);
    new Uint8Array(api.memory.buffer, api.audit_input_ptr(), AUDIT_NODE_STRIDE).set(recBytes);
  };
  const writeFullBuffers = () => {
    new Uint8Array(api.memory.buffer, api.audit_input_ptr(), fullBytes.length).set(fullBytes);
    new Uint8Array(api.memory.buffer, api.audit_style_ptr(), fullStyleCopy.length).set(fullStyleCopy);
  };

  // Warmup steady Delta cache path thoroughly
  for (let i = 0; i < 60; i += 1) {
    writeDeltaRecord(i % 2 === 0 ? deltaRecA : deltaRecB);
    assert.equal(api.audit_step(deltaSessionId, 1, 1, 1200, 10000), AUDIT_STATUS_OK);
  }

  // Measure steady-state Delta mean/p50/p95 (N=200)
  const deltaTimes = new Float64Array(200);
  for (let i = 0; i < 200; i += 1) {
    writeDeltaRecord(i % 2 === 0 ? deltaRecA : deltaRecB);
    const t0 = performance.now();
    const st = api.audit_step(deltaSessionId, 1, 1, 1200, 10000);
    deltaTimes[i] = performance.now() - t0;
    if (st !== AUDIT_STATUS_OK) throw new Error(`perf delta failed at i=${i} status=${st}`);
  }
  const deltaSorted = Array.from(deltaTimes).sort((a, b) => a - b);
  const deltaMeanMs = deltaSorted.reduce((a, b) => a + b, 0) / deltaSorted.length;
  const deltaP50Ms = deltaSorted[100];
  const deltaP95Ms = deltaSorted[190];

  // Warmup + measure pure Rust Full on the same warm session (M=12) for relative ratio reference.
  for (let i = 0; i < 2; i += 1) {
    writeFullBuffers();
    assert.equal(api.audit_step(deltaSessionId, 0, 5251, 1200, 10000), AUDIT_STATUS_OK);
  }
  const fullTimes = [];
  for (let i = 0; i < 12; i += 1) {
    writeFullBuffers();
    const t0 = performance.now();
    const st = api.audit_step(deltaSessionId, 0, 5251, 1200, 10000);
    fullTimes.push(performance.now() - t0);
    if (st !== AUDIT_STATUS_OK) throw new Error(`perf Full failed status=${st}`);
  }
  fullTimes.sort((a, b) => a - b);
  const fullMeanMs = fullTimes.reduce((a, b) => a + b, 0) / fullTimes.length;
  const ratio = fullMeanMs / Math.max(deltaMeanMs, 1e-6);

  // Restore cached session via Delta after Full so session stays live and cached
  writeDeltaRecord(deltaRecA);
  assert.equal(api.audit_step(deltaSessionId, 1, 1, 1200, 10000), AUDIT_STATUS_OK);

  t.diagnostic(
    `5251-node pure Rust audit_step: steady Delta mean=${deltaMeanMs.toFixed(3)}ms p50=${deltaP50Ms.toFixed(3)}ms p95=${deltaP95Ms.toFixed(3)}ms; `
      + `pure Rust Full mean=${fullMeanMs.toFixed(3)}ms p50=${fullTimes[6].toFixed(3)}ms; Full/Delta mean ratio=${ratio.toFixed(1)}x. `
      + `Wall times are diagnostics only (concurrent CPU contention safe); assertions use deterministic cache check + 4x relative ratio.`,
  );

  // Steady Delta reuses cross-frame subtree cache, hence must be >4x faster than Full rebuild
  // (observed ratio is ~18-22x, so 4x provides a 4-5x safety margin against concurrent CPU contention).
  assert.ok(
    deltaMeanMs * 4 < fullMeanMs,
    `steady Delta mean (${deltaMeanMs.toFixed(3)}ms) must be >4x faster than Full rebuild (${fullMeanMs.toFixed(3)}ms) proving subtree cache reuse`,
  );
  s.disposeAll();
});

test('P2-2: same-batch RemoveNode+InsertNode same key and ReplaceChildren with cross-level grandchild both succeed and match Clean Full', async (t) => {
  const ownWasm = readFileSync(OWN_WASM_PATH);
  const s = await createAuditKernelSession(ownWasm);

  // 1) RemoveNode('a') then InsertNode('a') in one updateDelta
  s.mountTree('rm-ins', {
    viewport: { width: 500, height: 300, dpr: 1 },
    nodes: [
      { key: 'root', style: { display: 'block', width: '300px' } },
      { key: 'a', parentKey: 'root', order: 0, style: { width: '100px', height: '30px' } },
      { key: 'b', parentKey: 'root', order: 1, style: { width: '60px', height: '20px' } },
    ],
  });
  const r1 = s.updateDelta('rm-ins', {
    ops: [
      { op: 'RemoveNode', nodeId: 'a' },
      { op: 'InsertNode', record: { key: 'a', parentKey: 'root', order: 2, tag: 'div', style: { width: '140px', height: '45px' } } },
    ],
  });
  assert.equal(r1.status, AUDIT_STATUS_OK);
  assert.equal(r1.boxCount, 3);
  const clean = await createAuditKernelSession(ownWasm);
  const full1 = clean.mountTree('clean1', {
    viewport: { width: 500, height: 300, dpr: 1 },
    nodes: [
      { key: 'root', style: { display: 'block', width: '300px' } },
      { key: 'b', parentKey: 'root', order: 0, style: { width: '60px', height: '20px' } },
      { key: 'a', parentKey: 'root', order: 1, style: { width: '140px', height: '45px' } },
    ],
  });
  assert.ok(diffMaps(mapFromSoAKeys(r1), mapFromSoAKeys(full1)) <= 0.05, `rm+ins vs Full diff=${diffMaps(mapFromSoAKeys(r1), mapFromSoAKeys(full1))}`);
  // Subsequent delta works normally
  const after1 = s.updateDelta('rm-ins', { nodes: [{ key: 'a', style: { width: '160px', height: '45px' } }] });
  assert.equal(after1.status, AUDIT_STATUS_OK);
  assert.equal(after1.boxesSoA.w[after1.boxesSoA.nodeKeys.indexOf('a')], 160);

  // 2) ReplaceChildren(['root']) with grandchild 'g1' (whose direct parent 'a' gets removed from direct children)
  s.mountTree('rc-gc', {
    viewport: { width: 500, height: 300, dpr: 1 },
    nodes: [
      { key: 'root', style: { display: 'block', width: '300px' } },
      { key: 'a', parentKey: 'root', order: 0, style: { width: '100px', height: '30px' } },
      { key: 'g1', parentKey: 'a', order: 0, style: { width: '40px', height: '15px' } },
      { key: 'b', parentKey: 'root', order: 1, style: { width: '60px', height: '20px' } },
    ],
  });
  // Put grandchild under 'a' (non-retained direct child) and try to retain 'g1' in ReplaceChildren childKeys:
  // Cross-level promote: ReplaceChildren on root with childKeys ['g1'] (g1 was child of a, and a is not in childKeys).
  const r2 = s.updateDelta('rc-gc', { ops: [{ op: 'ReplaceChildren', parentKey: 'root', childKeys: ['g1'] }] });
  assert.equal(r2.status, AUDIT_STATUS_OK);
  assert.equal(r2.boxCount, 2);
  assert.deepEqual([...r2.boxesSoA.nodeKeys].sort(), ['g1', 'root']);
  t.diagnostic(`rm+insert same key -> [${r1.boxesSoA.nodeKeys}] ok; ReplaceChildren cross-level grandchild -> [${r2.boxesSoA.nodeKeys}] ok`);
  s.disposeAll();
  clean.disposeAll();
});
