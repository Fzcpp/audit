import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { compileFullFrame, buildDeltaFrame } from '../../src/lk2/frame.mjs';
import {
  AUDIT_NODE_FLAGS,
  AUDIT_NODE_STRIDE,
  AUDIT_STATUS_OK,
  AUDIT_STATUS_PROTOCOL_ERROR,
  AUDIT_STATUS_RESYNC,
  createAuditKernelSession,
} from '../../kernel/session.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const OWN_WASM_PATH = path.resolve(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
const EMPTY_TEXT = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function findBaselineWasm() {
  const candidates = [];
  const pushRoot = (root) => {
    if (root) candidates.push(path.join(root, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
  };
  if (process.env.AUDIT_TYPORA_ROOT) pushRoot(path.resolve(process.env.AUDIT_TYPORA_ROOT));
  pushRoot(path.resolve(AUDIT_DIR, '..', 'typora-wt-audit'));
  pushRoot(path.resolve(AUDIT_DIR, '..', '..', 'typora-wt-audit'));
  let dir = AUDIT_DIR;
  for (let i = 0; i < 12; i += 1) {
    pushRoot(path.join(dir, 'typora-wt-audit'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const c of candidates) if (isFile(c)) return c;
  return null;
}

function mapFromSoA(res) {
  const m = new Map();
  for (let i = 0; i < res.boxCount; i += 1) {
    m.set(res.boxesSoA.nodeKeys[i], [res.boxesSoA.x[i], res.boxesSoA.y[i], res.boxesSoA.w[i], res.boxesSoA.h[i]]);
  }
  return m;
}

function diffMaps(a, b) {
  if (a.size !== b.size) return Infinity;
  let err = 0;
  for (const [k, ra] of a) {
    const rb = b.get(k);
    if (!rb) return Infinity;
    for (let j = 0; j < 4; j += 1) err = Math.max(err, Math.abs(ra[j] - rb[j]));
  }
  return err;
}

function writeRawNode(buf, off, f) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  dv.setUint32(off + 0, f.nodeId >>> 0, true);
  dv.setInt32(off + 4, f.parentLocal !== undefined ? f.parentLocal : -2, true);
  dv.setUint32(off + 8, f.styleId >>> 0, true);
  dv.setUint32(off + 12, f.flags >>> 0, true);
  dv.setUint32(off + 20, f.order || 0, true);
  dv.setUint32(off + 40, 1, true);
  dv.setUint32(off + 44, 1, true);
}

test('P1-1: invalidate merged with SetStyle / SetText / MoveNode / patch.nodes keeps all updates and stays in sync', async (t) => {
  const ownWasm = readFileSync(OWN_WASM_PATH);
  const flexDesc = {
    viewport: { width: 800, height: 600, dpr: 1 },
    nodes: [
      { key: 'root', style: { display: 'flex', width: '500px', columnGap: '10px' } },
      { key: 'a', parentKey: 'root', order: 0, style: { width: '100px', height: '30px' } },
      { key: 'b', parentKey: 'root', order: 1, style: { width: '80px', height: '30px' } },
      { key: 'c', parentKey: 'root', order: 2, style: { width: '70px', height: '30px' } },
    ],
  };

  const cases = [
    {
      name: 'SetStyle + invalidate (ops)',
      patch: {
        ops: [
          { op: 'SetStyle', nodeId: 'a', style: { width: '150px', height: '30px' } },
          { op: 'invalidate', key: 'a' },
        ],
      },
      expectedNodes: (base) => base.map((n) => (n.key === 'a' ? { ...n, style: { width: '150px', height: '30px' } } : n)),
    },
    {
      name: 'patch.nodes SetStyle + ops invalidate (reviewer repro)',
      patch: {
        nodes: [{ key: 'a', style: { width: '150px', height: '30px' } }],
        ops: [{ op: 'invalidate', key: 'a' }],
      },
      expectedNodes: (base) => base.map((n) => (n.key === 'a' ? { ...n, style: { width: '150px', height: '30px' } } : n)),
    },
    {
      name: 'SetText(advances) + invalidate',
      patch: {
        ops: [
          { op: 'SetText', nodeId: 'b', text: 'hello', advances: [8, 8, 8, 8, 8] },
          { op: 'invalidate', key: 'b' },
        ],
      },
      expectedNodes: (base) => base.map((n) => (n.key === 'b' ? { ...n, text: 'hello', advances: [8, 8, 8, 8, 8] } : n)),
    },
    {
      name: 'MoveNode + invalidate',
      patch: {
        ops: [
          { op: 'MoveNode', nodeId: 'a', parentId: 'root', order: 2 },
          { op: 'invalidate', key: 'a' },
        ],
      },
      expectedNodes: (base) => base.map((n) => (n.key === 'a' ? { ...n, order: 2 } : n)),
    },
    {
      name: 'SetStyle + SetText + MoveNode + invalidate all combined',
      patch: {
        nodes: [{ key: 'a', style: { width: '175px', height: '36px' } }],
        ops: [
          { op: 'SetText', key: 'a', text: 'ok', advances: [10, 10] },
          { op: 'MoveNode', nodeId: 'a', parentId: 'root', order: 2 },
          { op: 'invalidate', key: 'a' },
        ],
      },
      expectedNodes: (base) => base.map((n) => (n.key === 'a' ? { ...n, style: { width: '175px', height: '36px' }, text: 'ok', advances: [10, 10], order: 2 } : n)),
    },
  ];

  let maxOverall = 0;
  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    const s = await createAuditKernelSession(ownWasm);
    const clean = await createAuditKernelSession(ownWasm);
    const tk = `inv-${i}`;
    assert.equal(s.mountTree(tk, flexDesc).status, 0);

    const r1 = s.updateDelta(tk, c.patch);
    assert.equal(r1.status, AUDIT_STATUS_OK, `${c.name}: status=${r1.status}`);

    const full1 = clean.mountTree(`clean-${i}-a`, {
      viewport: flexDesc.viewport,
      nodes: c.expectedNodes(flexDesc.nodes),
    });
    const diff1 = diffMaps(mapFromSoA(r1), mapFromSoA(full1));
    maxOverall = Math.max(maxOverall, diff1);
    assert.ok(diff1 <= 0.05, `${c.name}: r1 vs Clean Full maxErr=${diff1}`);

    // Next frame only modifies unrelated node c -> a/b modifications must persist
    const r2 = s.updateDelta(tk, { nodes: [{ key: 'c', style: { width: '95px', height: '30px' } }] });
    assert.equal(r2.status, AUDIT_STATUS_OK);
    const expectedNext = c.expectedNodes(flexDesc.nodes).map((n) => (n.key === 'c' ? { ...n, style: { width: '95px', height: '30px' } } : n));
    const full2 = clean.mountTree(`clean-${i}-b`, { viewport: flexDesc.viewport, nodes: expectedNext });
    const diff2 = diffMaps(mapFromSoA(r2), mapFromSoA(full2));
    maxOverall = Math.max(maxOverall, diff2);
    assert.ok(diff2 <= 0.05, `${c.name}: next unrelated delta mismatch maxErr=${diff2}`);
    if (c.name.includes('SetStyle') || c.name.includes('patch.nodes')) {
      assert.equal(r2.boxesSoA.w[r2.boxesSoA.nodeKeys.indexOf('a')], c.name.includes('175px') || JSON.stringify(c.patch).includes('175px') ? 175 : 150);
    }

    s.disposeAll();
    clean.disposeAll();
  }
  t.diagnostic(`5 invalidate combinations + subsequent unrelated delta all match Clean Full; overall maxErr=${maxOverall.toFixed(6)}px`);
});

test('P2-1: raw ABI REMOVE on unknown node_id without IS_NEW returns 2 (matches baseline RemoveSubtree), box_count=0, next Delta=1', async (t) => {
  const ownWasm = readFileSync(OWN_WASM_PATH);
  const basePath = findBaselineWasm();
  if (basePath) {
    const { instance } = await WebAssembly.instantiate(readFileSync(basePath));
    const bapi = instance.exports;
    const rawStep = (bytes) => {
      const ptr = bapi.alloc(bytes.byteLength);
      new Uint8Array(bapi.memory.buffer, ptr, bytes.byteLength).set(bytes);
      const len = bapi.kernel_step(ptr, bytes.byteLength);
      return new DataView(bapi.memory.buffer, bapi.result_ptr(), len).getUint8(6);
    };
    const vp = { width: 300, height: 200, dpr: 1 };
    rawStep(compileFullFrame({
      treeKey: 'base-rm', frameId: 1, viewport: vp, flags: 0x06,
      styles: [{ id: 1, style: { width: '200px' } }, { id: 2, style: { width: '50px' } }],
      texts: [{ id: 1, bundle: EMPTY_TEXT }],
      nodes: [
        { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
        { id: 2, parentId: 1, order: 0, styleId: 2, textRef: 1, tag: 'div' },
      ],
    }).bytes);
    const rmBytes = buildDeltaFrame({
      treeKey: 'base-rm', frameId: 2, viewport: vp,
      ops: [{ op: 'RemoveSubtree', nodeId: 999 }],
    });
    const baselineStatus = rawStep(rmBytes.bytes || rmBytes);
    t.diagnostic(`baseline RemoveSubtree(unknown 999) LKO2 status=${baselineStatus}`);
    assert.equal(baselineStatus, AUDIT_STATUS_PROTOCOL_ERROR);
  }

  const { instance } = await WebAssembly.instantiate(ownWasm);
  const api = instance.exports;
  assert.equal(api.audit_session_new(8888, 300, 200, 1), 0);

  // Unknown REMOVE before Full -> RESYNC(1) (session not yet Full-initialized)
  api.audit_style_ensure_capacity(64);
  new DataView(api.memory.buffer).setUint32(api.audit_style_ptr(), 0, true);
  api.audit_input_ensure_capacity(128);
  let inBuf = new Uint8Array(api.memory.buffer, api.audit_input_ptr(), 128);
  writeRawNode(inBuf, 0, { nodeId: 997, styleId: 1, flags: AUDIT_NODE_FLAGS.REMOVE | AUDIT_NODE_FLAGS.KEEP_PARENT });
  assert.equal(api.audit_step(8888, 1, 1, 300, 200), AUDIT_STATUS_RESYNC);

  // Mount a live Full session via JS binding on same instance
  const s2 = await createAuditKernelSession(api);
  s2.mountTree('rm-abi', {
    viewport: { width: 300, height: 200, dpr: 1 },
    nodes: [
      { key: 'r', style: { display: 'block', width: '200px' } },
      { key: 'a', parentKey: 'r', style: { width: '50px', height: '20px' } },
    ],
  });
  const sid = s2.sessionInfo('rm-abi').sessionId;
  const rec = s2._trees.get('rm-abi');
  const aStyleId = rec.nodes.get('a').styleId;

  // Unknown REMOVE without IS_NEW -> 2, box_count=0, next Delta -> 1
  api.audit_style_ensure_capacity(64);
  new DataView(api.memory.buffer).setUint32(api.audit_style_ptr(), 0, true);
  api.audit_input_ensure_capacity(128);
  inBuf = new Uint8Array(api.memory.buffer, api.audit_input_ptr(), 128);
  writeRawNode(inBuf, 0, { nodeId: 997, styleId: aStyleId, flags: AUDIT_NODE_FLAGS.REMOVE | AUDIT_NODE_FLAGS.KEEP_PARENT });
  assert.equal(api.audit_step(sid, 1, 1, 300, 200), AUDIT_STATUS_PROTOCOL_ERROR);
  assert.equal(api.audit_box_count(), 0);
  assert.equal(api.audit_status(), AUDIT_STATUS_PROTOCOL_ERROR);

  // Next ordinary valid Delta -> 1 (RESYNC)
  inBuf = new Uint8Array(api.memory.buffer, api.audit_input_ptr(), 64);
  writeRawNode(inBuf, 0, { nodeId: rec.nodeIdByKey.get('a'), styleId: aStyleId, flags: AUDIT_NODE_FLAGS.SET_STYLE | AUDIT_NODE_FLAGS.KEEP_PARENT });
  assert.equal(api.audit_step(sid, 1, 1, 300, 200), AUDIT_STATUS_RESYNC);
  assert.equal(api.audit_box_count(), 0);

  // Full recovery clean, then a normal IS_NEW insert still works
  s2.mountTree('rm-abi', {
    viewport: { width: 300, height: 200, dpr: 1 },
    nodes: [
      { key: 'r', style: { display: 'block', width: '200px' } },
      { key: 'a', parentKey: 'r', style: { width: '50px', height: '20px' } },
    ],
  });
  assert.equal(s2.sessionInfo('rm-abi').nodeCount, 2);

  api.audit_style_ensure_capacity(64);
  new DataView(api.memory.buffer).setUint32(api.audit_style_ptr(), 0, true);
  api.audit_input_ensure_capacity(64);
  inBuf = new Uint8Array(api.memory.buffer, api.audit_input_ptr(), 64);
  writeRawNode(inBuf, 0, { nodeId: 70005, styleId: aStyleId, flags: AUDIT_NODE_FLAGS.IS_NEW | AUDIT_NODE_FLAGS.PARENT_BY_ID });
  new DataView(api.memory.buffer, api.audit_input_ptr(), 64).setUint32(56, rec.nodeIdByKey.get('r'), true);
  assert.equal(api.audit_step(sid, 1, 1, 300, 200), AUDIT_STATUS_OK);
  assert.equal(api.audit_box_count(), 3);

  s2.disposeAll();
  t.diagnostic('unknown REMOVE without IS_NEW -> 2, box_count=0, next Delta -> 1, Full clean, subsequent IS_NEW Delta -> 0');
});
