import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeStyle, styleContentKey } from '../../src/lk2/frame.mjs';
import {
  AUDIT_REF_SPACE,
  AUDIT_STATUS_OK,
  AuditKernelSessionError,
  createAuditKernelSession,
} from '../../kernel/session.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const SESSION_PATH = path.join(AUDIT_DIR, 'kernel', 'session.mjs');
const WASM_PATH = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
const ROOT_SENTINEL = 0xffffffff;

function wasmBytes() {
  return readFileSync(WASM_PATH);
}

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function randInt(rng, maxExclusive) {
  return Math.floor(rng() * maxExclusive);
}

function pick(rng, arr) {
  return arr[randInt(rng, arr.length)];
}

function shuffleInPlace(arr, rng) {
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = randInt(rng, i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function sortedNums(arr) {
  return Array.from(arr).sort((a, b) => a - b);
}

function modelSnapshot(rec) {
  const nodes = new Map();
  for (const [k, n] of rec.nodes) {
    nodes.set(k, {
      key: n.key,
      parentKey: n.parentKey,
      order: n.order,
      styleId: n.styleId,
      kernelNodeId: n.kernelNodeId,
      tag: n.tag,
      parentKernelNodeId: n.parentKernelNodeId,
      parentId: n.parentId,
    });
  }
  return {
    nodes,
    roots: Array.from(rec.roots),
    orderedKeys: rec.orderedNodes.map((n) => n.key),
    nodeIdByKey: Array.from(rec.nodeIdByKey.entries()),
    keyByNodeId: Array.from(rec.keyByNodeId.entries()),
    nextKernelNodeId: rec.nextKernelNodeId,
    viewport: { ...rec.viewport },
    live: rec.live,
    hasMountedOnce: rec.hasMountedOnce,
  };
}

function assertModelSnapshotEqual(actual, expected, label = '') {
  assert.equal(actual.nodes.size, expected.nodes.size, `${label}: nodes.size mismatch`);
  assert.deepEqual(Array.from(actual.nodes.keys()), Array.from(expected.nodes.keys()), `${label}: nodes key order/set changed`);
  for (const [k, en] of expected.nodes) {
    const an = actual.nodes.get(k);
    assert.ok(an, `${label}: missing node ${String(k)}`);
    assert.deepEqual(an, en, `${label}: node ${String(k)} differs`);
  }
  assert.deepEqual(actual.roots, expected.roots, `${label}: roots changed`);
  assert.deepEqual(actual.orderedKeys, expected.orderedKeys, `${label}: orderedKeys changed`);
  assert.deepEqual(actual.nodeIdByKey, expected.nodeIdByKey, `${label}: nodeIdByKey changed`);
  assert.deepEqual(actual.keyByNodeId, expected.keyByNodeId, `${label}: keyByNodeId changed`);
  assert.equal(actual.nextKernelNodeId, expected.nextKernelNodeId, `${label}: nextKernelNodeId changed`);
  assert.deepEqual(actual.viewport, expected.viewport, `${label}: viewport changed`);
  assert.equal(actual.live, expected.live, `${label}: record.live changed`);
  assert.equal(actual.hasMountedOnce, expected.hasMountedOnce, `${label}: hasMountedOnce changed`);
}

function assertLiveBijection(rec) {
  assert.equal(rec.nodeIdByKey.size, rec.nodes.size, 'nodeIdByKey must only contain live keys');
  assert.equal(rec.keyByNodeId.size, rec.nodes.size, 'keyByNodeId must only contain live kernelNodeIds');
  for (const [key, node] of rec.nodes) {
    assert.equal(rec.nodeIdByKey.get(key), node.kernelNodeId);
    assert.equal(rec.keyByNodeId.get(node.kernelNodeId), key);
  }
}

function assertSessionUnchanged(session, treeKey, before, label = '') {
  const rec = session._trees.get(treeKey);
  assert.equal(rec.nodes, before.refs.nodesMap, `${label}: record.nodes Map identity replaced without commit`);
  assert.equal(rec.nodeIdByKey, before.refs.n2kMap, `${label}: record.nodeIdByKey Map identity replaced`);
  assert.equal(rec.keyByNodeId, before.refs.k2nMap, `${label}: record.keyByNodeId Map identity replaced`);
  for (const [k, obj] of before.refs.nodeObjs) {
    assert.equal(rec.nodes.get(k), obj, `${label}: committed node object mutated/replaced in place for ${String(k)}`);
  }
  assertModelSnapshotEqual(modelSnapshot(rec), before.model, label);
  assert.deepEqual(session.sessionInfo(treeKey), before.info, `${label}: sessionInfo (incl. internedStyleCount) changed`);
  assert.equal(session._stylesById.size, before.styleInternCount, `${label}: _stylesById leaked uncommitted styles`);
  assert.equal(session._styleIds.size, before.styleKeyCount, `${label}: _styleIds leaked uncommitted keys`);
  assert.equal(session._textIds.size, before.textInternCount, `${label}: _textIds leaked uncommitted text bundles`);
  assert.deepEqual(Array.from(session.rawOutputView()), before.rawOutput, `${label}: wasm output buffer touched`);
  assert.equal(session.exports.audit_box_count() >>> 0, before.wasmBoxCount, `${label}: wasm box_count changed`);
}

function captureSessionState(session, treeKey) {
  const rec = session._trees.get(treeKey);
  const nodeObjs = new Map();
  for (const [k, n] of rec.nodes) nodeObjs.set(k, n);
  return {
    refs: { nodesMap: rec.nodes, n2kMap: rec.nodeIdByKey, k2nMap: rec.keyByNodeId, nodeObjs },
    model: modelSnapshot(rec),
    info: session.sessionInfo(treeKey),
    styleInternCount: session._stylesById.size,
    styleKeyCount: session._styleIds.size,
    textInternCount: session._textIds.size,
    rawOutput: Array.from(session.rawOutputView()),
    wasmBoxCount: session.exports.audit_box_count() >>> 0,
  };
}

function rectsByKey(res) {
  const m = new Map();
  for (let i = 0; i < res.boxCount; i += 1) {
    m.set(res.boxesSoA.nodeKeys[i], [res.boxesSoA.x[i], res.boxesSoA.y[i], res.boxesSoA.w[i], res.boxesSoA.h[i]]);
  }
  return m;
}

function maxRectDiff(a, b) {
  if (a.size !== b.size) return Infinity;
  let maxErr = 0;
  for (const [k, ra] of a) {
    const rb = b.get(k);
    if (!rb) return Infinity;
    for (let i = 0; i < 4; i += 1) maxErr = Math.max(maxErr, Math.abs(ra[i] - rb[i]));
  }
  return maxErr;
}

function m99FiveNodeDescriptor() {
  return {
    viewport: { width: 400, height: 300, dpr: 1 },
    nodes: [
      { key: 2, parentKey: null, tag: 'div', style: { display: 'block', width: '100px', height: '50px' } },
      { key: 5, parentKey: 2, tag: 'div', style: { display: 'block', width: '60px', height: '30px' } },
      { key: 3, parentKey: null, tag: 'div', style: { display: 'block', width: '100px', height: '50px' } },
      { key: 4, parentKey: 3, tag: 'div', style: { display: 'block', width: '50px', height: '25px' } },
      { key: 9, parentKey: 3, tag: 'div', style: { display: 'block', width: '40px', height: '20px' } },
    ],
  };
}

test('① M99 minimal repro: external keys [2,5,3,4,9], kernelNodeIds 1..5, remove [2,5] or [2] both leave [3,4,9] with no extra removedKeys', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    let caseSeq = 0;
    const runCase = (removeArr, expectedIgnored) => {
      caseSeq += 1;
      const tk = `m99-${caseSeq}`;
      assert.equal(session.mountTree(tk, m99FiveNodeDescriptor()).status, AUDIT_STATUS_OK);
      const rec = session._trees.get(tk);
      assert.deepEqual(Array.from(rec.keyByNodeId.entries()), [[1, 2], [2, 5], [3, 3], [4, 4], [5, 9]], 'premise: key 2->id1, 5->id2, 3->id3, 4->id4, 9->id5');
      assert.deepEqual(Array.from(rec.nodeIdByKey.entries()), [[2, 1], [5, 2], [3, 3], [4, 4], [9, 5]]);

      const beforeIgnoredStats = session.stats.ignoredMissingRemoveCount;
      const patchModel = session._applyPatchToModel(rec, { remove: removeArr });
      assert.deepEqual(Array.from(patchModel.nodes.keys()), [3, 4, 9]);
      assert.deepEqual(sortedNums(patchModel.removedKeys), [2, 5], 'removedKeys has exactly [2,5], no surviving key 9');
      assert.ok(!patchModel.removedKeys.includes(9));
      assert.deepEqual(sortedNums(patchModel.removedKernelIds), [1, 2], 'only kernelNodeIds 1 and 2 removed; kernelNodeId 5 (key 9) untouched');

      const res = session.updateDelta(tk, { remove: removeArr });
      assert.equal(res.status, AUDIT_STATUS_OK);
      assert.equal(res.boxCount, 3);
      assert.deepEqual(sortedNums(res.boxesSoA.nodeKeys), [3, 4, 9]);
      assert.deepEqual(sortedNums(rec.nodes.keys()), [3, 4, 9]);
      assert.deepEqual(sortedNums(rec.lastRemovedKeys), [2, 5]);
      assert.equal(rec.lastRemovedKeys.includes(9), false);
      assertLiveBijection(rec);
      assert.equal(rec.keyByNodeId.get(5), 9, 'kernelNodeId 5 still maps to surviving external key 9');
      assert.equal(session.stats.ignoredMissingRemoveCount - beforeIgnoredStats, expectedIgnored);
      return modelSnapshot(rec).nodes;
    };

    const afterBoth = runCase([2, 5], 1);
    const afterRootOnly = runCase([2], 0);
    const afterDuplicate = runCase([2, 5, 5, 999, 2], 4);
    assert.deepEqual(afterBoth, afterRootOnly);
    assert.deepEqual(afterDuplicate, afterRootOnly);

    // Other remove entry points obey the same pure external-key idempotent semantics.
    for (const patch of [
      { removeKeys: [2, 5] },
      { remove: [5, 2] },
      { ops: [{ op: 'RemoveSubtree', nodeId: 2 }, { op: 'RemoveNode', nodeId: 5 }] },
      { nodes: [{ key: 2, remove: true }, { key: 5, remove: true }] },
    ]) {
      session.mountTree('m99-alt', m99FiveNodeDescriptor());
      const r = session.updateDelta('m99-alt', patch);
      assert.equal(r.status, AUDIT_STATUS_OK);
      assert.deepEqual(sortedNums(r.boxesSoA.nodeKeys), [3, 4, 9], `patch ${JSON.stringify(patch)} survivors`);
      assert.deepEqual(sortedNums(session._trees.get('m99-alt').lastRemovedKeys), [2, 5]);
    }

    // Pure removal of an already-missing external key that collides with a live kernelNodeId (5 -> kernelNodeId of 9):
    // idempotent ignore, empty removedKeys / removedKernelIds, node 9 untouched.
    session.mountTree('m99-idem', m99FiveNodeDescriptor());
    session.updateDelta('m99-idem', { remove: [2] });
    const rec = session._trees.get('m99-idem');
    const key9Before = { ...rec.nodes.get(9) };
    const idem = session.updateDelta('m99-idem', { remove: [5] });
    assert.equal(idem.status, AUDIT_STATUS_OK);
    assert.equal(idem.resyncRecovered, false);
    assert.deepEqual(sortedNums(idem.boxesSoA.nodeKeys), [3, 4, 9]);
    assert.deepEqual(rec.lastRemovedKeys, []);
    assert.deepEqual({ ...rec.nodes.get(9) }, key9Before);
  } finally {
    session.disposeAll();
  }
});

test('non-remove ops on missing external numeric keys throw UNKNOWN_NODE_KEY and never touch colliding live kernelNodeId nodes', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    session.mountTree('t', m99FiveNodeDescriptor());
    session.updateDelta('t', { remove: [2] }); // external key 5 gone; kernelNodeId 5 belongs to live external key 9
    const rec = session._trees.get('t');

    const cases = [
      { ops: [{ op: 'SetStyle', nodeId: 5, style: { width: '999px', height: '99px' } }] },
      { ops: [{ op: 'SetStyle', key: 5, style: { width: '999px' } }] },
      { ops: [{ op: 'SetText', nodeId: 5, text: 'hijack', advances: [8, 8, 8, 8, 8, 8] }] },
      { ops: [{ op: 'MoveNode', nodeId: 5, parentId: 3, order: 0 }] },
      { ops: [{ op: 'MoveNode', key: 3, parentKey: 5, order: 0 }] }, // parent external key 5 missing, kernelNodeId 5 = key 9
      { nodes: [{ key: 3, parentKey: 5 }] },
      { ops: [{ op: 'SetChildrenOrder', parentKey: 5, childKeys: [3] }] },
      { ops: [{ op: 'SetChildrenOrder', parentKey: 3, childKeys: [5] }] },
      { ops: [{ op: 'ReplaceChildren', parentKey: 3, childKeys: [5] }] },
      { nodes: [{ key: 4, style: { width: '120px' } }, { opsBad: true }], ops: [{ op: 'SetStyle', nodeId: 5, style: { width: '1px' } }] },
    ];
    for (const patch of cases) {
      const before = captureSessionState(session, 't');
      assert.throws(
        () => session.updateDelta('t', patch),
        (err) => err instanceof AuditKernelSessionError && err.code === 'UNKNOWN_NODE_KEY',
        `expected UNKNOWN_NODE_KEY for ${JSON.stringify(patch)}`,
      );
      assertSessionUnchanged(session, 't', before, `non-remove missing ref ${JSON.stringify(patch)}`);
      assert.notEqual(rec.nodes.get(3).parentKey, 9, 'node 3 must not be reparented under colliding kernelNodeId owner 9');
    }

    // Unknown styleId in SetStyle / patch.nodes throws instead of silently applying {}.
    for (const patch of [
      { ops: [{ op: 'SetStyle', key: 9, styleId: 999999 }] },
      { nodes: [{ key: 9, styleId: 999999 }] },
      { ops: [{ op: 'SetStyle', key: 9, style: { width: '55px' } }, { op: 'SetStyle', key: 9, styleId: 999999 }] },
    ]) {
      const before = captureSessionState(session, 't');
      assert.throws(() => session.updateDelta('t', patch), TypeError);
      assertSessionUnchanged(session, 't', before, 'unknown styleId must roll back');
    }

    // Session remains live and immediately processes a normal delta without RESYNC or Full recovery.
    const ok = session.updateDelta('t', { ops: [{ op: 'SetStyle', key: 9, style: { width: '66px', height: '20px' } }] });
    assert.equal(ok.status, AUDIT_STATUS_OK);
    assert.equal(ok.kind, 'delta');
    assert.equal(ok.resyncRecovered, false);
    assert.equal(ok.boxesSoA.w[ok.boxesSoA.nodeKeys.indexOf(9)], 66);
    assert.deepEqual(sortedNums(ok.boxesSoA.nodeKeys), [3, 4, 9]);
  } finally {
    session.disposeAll();
  }
});

test('refSpace contract: default externalKey never consults keyByNodeId; explicit kernelNodeId paths are exact and live-only', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    assert.deepEqual(AUDIT_REF_SPACE, { EXTERNAL_KEY: 'externalKey', KERNEL_NODE_ID: 'kernelNodeId' });
    assert.ok(Object.isFrozen(AUDIT_REF_SPACE));

    const desc = {
      viewport: { width: 500, height: 400, dpr: 1 },
      nodes: [
        { key: 10, parentKey: null, style: { display: 'block', width: '200px', height: '100px' } },
        { key: 20, parentKey: 10, style: { display: 'block', width: '60px', height: '20px' } },
        { key: 30, parentKey: 10, style: { display: 'block', width: '70px', height: '20px' } },
        { key: 40, parentKey: null, style: { display: 'block', width: '90px', height: '40px' } },
      ],
    };
    session.mountTree('k', desc);
    const rec = session._trees.get('k');
    // external keys [10,20,30,40] -> kernelNodeIds [1,2,3,4]
    assert.deepEqual(Array.from(rec.keyByNodeId.entries()), [[1, 10], [2, 20], [3, 30], [4, 40]]);

    // Default externalKey: remove 2 (a numeric kernelNodeId, NOT an external key here) is ignored.
    let r = session.updateDelta('k', { remove: [2] });
    assert.equal(r.status, AUDIT_STATUS_OK);
    assert.deepEqual(sortedNums(r.boxesSoA.nodeKeys), [10, 20, 30, 40], 'numeric ref 2 in default space is external key 2 (absent), never kernelNodeId 2 (=key 20)');

    // Explicit options.refSpace='kernelNodeId': remove [2] removes kernelNodeId 2 (= external key 20) and subtree.
    r = session.updateDelta('k', { remove: [2] }, { refSpace: 'kernelNodeId' });
    assert.equal(r.status, AUDIT_STATUS_OK);
    assert.deepEqual(sortedNums(r.boxesSoA.nodeKeys), [10, 30, 40]);
    assert.equal(rec.keyByNodeId.has(2), false, 'kernelNodeId 2 removed from live bijection');

    // Dead kernelNodeId 2 must never resolve again via explicit kernelNodeId space or wrapper.
    r = session.updateDelta('k', { remove: [2] }, { refSpace: 'kernelNodeId' });
    assert.equal(r.status, AUDIT_STATUS_OK);
    assert.deepEqual(sortedNums(r.boxesSoA.nodeKeys), [10, 30, 40]);

    // Explicit patch.refSpace + SetStyle via nodeId interpreted as kernelNodeId.
    const kid30 = rec.nodeIdByKey.get(30); // 3
    r = session.updateDelta('k', { ops: [{ op: 'SetStyle', nodeId: kid30, style: { width: '111px', height: '20px' } }], refSpace: 'kernelNodeId' });
    assert.equal(r.boxesSoA.w[r.boxesSoA.nodeKeys.indexOf(30)], 111);

    // Dedicated method updateDeltaByKernelNodeId + op.kernelNodeId + { kernelNodeId } wrapper + { key } override.
    r = session.updateDeltaByKernelNodeId('k', { ops: [{ op: 'SetStyle', nodeId: rec.nodeIdByKey.get(40), style: { width: '123px', height: '40px' } }] });
    assert.equal(r.boxesSoA.w[r.boxesSoA.nodeKeys.indexOf(40)], 123);

    // op.kernelNodeId explicit field works even inside default externalKey patch.
    r = session.updateDelta('k', { ops: [{ op: 'SetStyle', kernelNodeId: rec.nodeIdByKey.get(10), style: { width: '222px', height: '100px' } }] });
    assert.equal(r.boxesSoA.w[r.boxesSoA.nodeKeys.indexOf(10)], 222);

    // Wrapper { kernelNodeId } for MoveNode parentKey and SetStyle target.
    const rootKid = rec.nodeIdByKey.get(10);
    r = session.updateDelta('k', {
      ops: [{ op: 'MoveNode', key: 30, parentKey: { kernelNodeId: rootKid }, order: 0 }],
    });
    assert.equal(r.status, AUDIT_STATUS_OK);
    assert.equal(rec.nodes.get(30).parentKey, 10);

    // Inside kernelNodeId batch, explicit { key: 40 } wrapper forces external key 40.
    r = session.updateDelta('k', { remove: [{ key: 40 }] }, { refSpace: 'kernelNodeId' });
    assert.equal(r.status, AUDIT_STATUS_OK);
    assert.deepEqual(sortedNums(r.boxesSoA.nodeKeys), [10, 30]);

    // Invalid refSpace value throws TypeError with no state change.
    const before = captureSessionState(session, 'k');
    assert.throws(() => session.updateDelta('k', { remove: [1] }, { refSpace: 'mixed' }), TypeError);
    assertSessionUnchanged(session, 'k', before, 'invalid refSpace');

    // Public return shape and method arity remain backward-compatible.
    const res = session.updateDelta('k', { nodes: [{ key: 30, style: { width: '44px', height: '20px' } }] });
    for (const key of ['status', 'boxesSoA', 'boxCount', 'needsFull', 'resyncRecovered', 'kind', 'viewport']) {
      assert.ok(Object.prototype.hasOwnProperty.call(res, key), `result keeps property ${key}`);
    }
    assert.equal(typeof res.status, 'number');
    assert.equal(typeof res.boxCount, 'number');
    assert.equal(typeof res.needsFull, 'boolean');
    assert.equal(typeof res.resyncRecovered, 'boolean');
    assert.equal(typeof res.kind, 'string');
    assert.equal(session.updateDelta.length, 1);
    assert.equal(session.mountTree.length, 1);
  } finally {
    session.disposeAll();
  }
});

test('inline TextBundle element kernelNodeIds are not re-mapped on MoveNode/SetStyle/invalidate or by external numeric collisions', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    const res = session.mountTree('t', {
      viewport: { width: 400, height: 300, dpr: 1 },
      nodes: [
        { key: 7, style: { display: 'block', width: '200px' } }, // kernelNodeId 1
        { key: 8, parentKey: 7, style: { display: 'block', width: '30px', height: '10px' } }, // kernelNodeId 2
        { key: 9, parentKey: 7, style: { display: 'block', width: '30px', height: '10px' } }, // kernelNodeId 3
        { key: 2, parentKey: 7, style: { display: 'inline-block', width: '20px', height: '20px' } }, // external 2 -> kernelNodeId 4
        { key: 100, parentKey: 7, style: { display: 'inline-block', width: '50px', height: '20px' }, inline: [{ kind: 'element', nodeKey: 2 }] }, // kernelNodeId 5
      ],
    });
    assert.equal(res.status, AUDIT_STATUS_OK);
    const rec = session._trees.get('t');
    const kidOfKey2 = rec.nodeIdByKey.get(2);
    assert.equal(kidOfKey2, 4, 'external key 2 has kernelNodeId 4 (distinct from external key 4)');
    assert.equal(rec.nodes.get(100).bundle.inline[0].nodeId, 4);

    const patches = [
      { ops: [{ op: 'MoveNode', key: 100, parentKey: null, order: 0 }] },
      { ops: [{ op: 'SetStyle', key: 100, style: { width: '60px', height: '20px' } }] },
      { ops: [{ op: 'invalidate', key: 100 }] },
      { ops: [{ op: 'SetText', key: 100, text: 'x', advances: [10] }] },
    ];
    // First three reuse existing bundle; fourth replaces text so inline becomes text-only (no element left).
    for (let i = 0; i < 3; i += 1) {
      const r = session.updateDelta('t', patches[i]);
      assert.equal(r.status, AUDIT_STATUS_OK);
      assert.equal(rec.nodes.get(100).bundle.inline[0].nodeId, kidOfKey2, `patch #${i} inline element must keep kernelNodeId ${kidOfKey2}`);
    }

    // MoveNode + SetText via normalized LK2 textBundle (numeric nodeId) and raw inline nodeKey both resolve to kidOfKey2.
    const rMoveInline = session.updateDelta('t', {
      ops: [
        { op: 'MoveNode', key: 100, parentKey: 7, order: 1 },
        { op: 'SetText', key: 100, textBundle: { text: '', inline: [{ kind: 'element', nodeId: kidOfKey2 }] } },
      ],
    });
    assert.equal(rMoveInline.status, AUDIT_STATUS_OK);
    const inlineEntry = rec.nodes.get(100).bundle.inline.find((e) => e.kind === 'element');
    assert.ok(inlineEntry, 'SetText bundle inline element preserved');
    assert.equal(inlineEntry.nodeId, kidOfKey2);

    const rRawInline = session.updateDelta('t', {
      nodes: [{ key: 100, inline: [{ kind: 'element', nodeKey: 2 }] }],
    });
    assert.equal(rRawInline.status, AUDIT_STATUS_OK);
    assert.equal(rec.nodes.get(100).bundle.inline[0].nodeId, kidOfKey2, 'raw inline nodeKey external key 2 resolves to kernelNodeId 4');

    // Unknown inline element refs (both raw inline nodeKey and explicit textBundle nodeId) fail atomically without ghost ids.
    for (const badInlinePatch of [
      { nodes: [{ key: 100, inline: [{ kind: 'element', nodeKey: 12345 }] }] },
      { ops: [{ op: 'SetText', key: 100, textBundle: { text: '', inline: [{ kind: 'element', nodeId: 12345 }] } }] },
    ]) {
      const before = captureSessionState(session, 't');
      assert.throws(
        () => session.updateDelta('t', badInlinePatch),
        (err) => err instanceof AuditKernelSessionError && err.code === 'UNKNOWN_NODE_KEY',
      );
      assertSessionUnchanged(session, 't', before, 'unknown inline ref rollback');
    }
    assertLiveBijection(rec);
  } finally {
    session.disposeAll();
  }
});

test('legacy remove equivalence: childrenByParent BFS matches naive external-key while(grew) on remaining model and removedKeys sets', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const rng = makeRng(0x9e3779b9);

  // Naive reference of original external-key remove semantics (only fixed: never fall back to keyByNodeId).
  const legacyRemoveModel = (committedNodes, patchRemove) => {
    const nodes = new Map();
    for (const [k, n] of committedNodes) nodes.set(k, { ...n });
    const removedKeys = [];
    const removeKeyExternal = (key) => {
      if (!nodes.has(key)) return;
      const subtreeKeys = new Set([key]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const [k, node] of nodes) {
          if (!subtreeKeys.has(k) && node.parentKey !== null && subtreeKeys.has(node.parentKey)) {
            subtreeKeys.add(k);
            grew = true;
          }
        }
      }
      for (const k of subtreeKeys) {
        if (nodes.has(k)) {
          nodes.delete(k);
          removedKeys.push(k);
        }
      }
    };
    for (const key of patchRemove) removeKeyExternal(key);
    const roots = [];
    for (const [key, n] of nodes) {
      if (n.parentKey === null || n.parentKey === undefined || !nodes.has(n.parentKey) || n.parentKey === key) {
        n.parentKey = null;
        roots.push(key);
      }
    }
    roots.sort((a, b) => (nodes.get(a).order - nodes.get(b).order) || (nodes.get(a).kernelNodeId - nodes.get(b).kernelNodeId));
    for (let pos = 0; pos < roots.length; pos += 1) nodes.get(roots[pos]).order = pos;
    return { nodes, roots, removedKeys };
  };

  try {
    const syntheticRecord = (nodesMap) => {
      const nodeIdByKey = new Map();
      const keyByNodeId = new Map();
      for (const [k, n] of nodesMap) {
        nodeIdByKey.set(k, n.kernelNodeId);
        keyByNodeId.set(n.kernelNodeId, k);
      }
      return {
        nodes: nodesMap,
        nodeIdByKey,
        keyByNodeId,
        nextKernelNodeId: nodeIdByKey.size + 1,
        viewport: { width: 800, height: 600, dpr: 1 },
        live: true,
        hasMountedOnce: true,
      };
    };

    // 600 randomized batches on trees with non-topological Map insertion order, overlapping/duplicate removes, and cross-space numbers.
    for (let round = 0; round < 600; round += 1) {
      const count = 30 + randInt(rng, 70);
      const pool = shuffleInPlace(Array.from({ length: 200 }, (_, i) => i + 1), rng).slice(0, count);
      const entries = pool.map((key, i) => ({
        key,
        kernelNodeId: i + 1,
        parentKey: i === 0 || rng() < 0.25 ? null : pool[randInt(rng, i)], // parent always earlier in logical index, shuffled in Map below
        order: randInt(rng, 50),
        styleId: 1 + randInt(rng, 4),
      }));
      // Build parent links acyclic by logical index (parent index < child index), then shuffle Map insertion order.
      for (const e of entries) {
        if (e.parentKey !== null && !pool.includes(e.parentKey)) e.parentKey = null;
      }
      // Guarantee acyclic: map parentKey only to keys that appear before it in entries index.
      const byKey = new Map(entries.map((e, idx) => [e.key, { ...e, idx }]));
      for (const e of byKey.values()) {
        if (e.parentKey !== null) {
          const p = byKey.get(e.parentKey);
          if (!p || p.idx >= e.idx || p.key === e.key) e.parentKey = null;
        }
      }
      const shuffled = shuffleInPlace(Array.from(byKey.values()), rng);
      const nodesMap = new Map(shuffled.map((n) => [n.key, { ...n }]));

      const removeList = [];
      const rmCount = 1 + randInt(rng, 25);
      for (let j = 0; j < rmCount; j += 1) {
        // Mix live keys, descendants of already-listed roots, and absent external keys that equal some live kernelNodeId.
        const mode = randInt(rng, 3);
        if (mode === 0) removeList.push(pick(rng, pool));
        else if (mode === 1) removeList.push(1 + randInt(rng, count)); // often equals a kernelNodeId
        else removeList.push(pick(rng, removeList.length ? removeList : pool));
      }

      const rec = syntheticRecord(nodesMap);
      const m1 = session._applyPatchToModel(rec, { remove: removeList });
      const m2 = session._applyPatchToModel(rec, { remove: removeList });
      const legacy = legacyRemoveModel(nodesMap, removeList);

      assert.deepEqual(Array.from(m1.nodes.keys()), Array.from(legacy.nodes.keys()), `round ${round}: remaining keys (incl. insertion order)`);
      assert.deepEqual(m1.removedKeys, m2.removedKeys, `round ${round}: removedKeys order must be deterministic`);
      assert.deepEqual(sortedNums(m1.removedKeys), sortedNums(legacy.removedKeys), `round ${round}: removedKeys multiset matches legacy`);
      assert.equal(m1.removedKeys.length, new Set(m1.removedKeys).size, 'a node present at batch start removed at most once unless reinserted (no reinserts here)');
      assert.equal(m1.nodes.size, legacy.nodes.size);
      for (const [k, ln] of legacy.nodes) {
        const mn = m1.nodes.get(k);
        assert.equal(mn.parentKey, ln.parentKey);
        assert.equal(mn.order, ln.order);
        assert.equal(mn.styleId, ln.styleId);
      }
    }
  } finally {
    session.disposeAll();
  }
});

// Pure external-key naive reference reducer for fuzz (no keyByNodeId lookups anywhere).
function createReferenceStyleRegistry() {
  const emptyNorm = normalizeStyle({});
  const styleById = new Map([[1, emptyNorm]]);
  const idByKey = new Map([[styleContentKey(emptyNorm), 1]]);
  let nextStyleId = 2;
  const cloneState = () => ({ styleById: new Map(styleById), idByKey: new Map(idByKey), nextStyleId });
  const resolveStyleId = (raw, fallback) => {
    if (raw === undefined || raw === null) return fallback || 1;
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      const st = normalizeStyle(raw);
      const k = styleContentKey(st);
      let id = idByKey.get(k);
      if (id === undefined) {
        id = nextStyleId;
        nextStyleId += 1;
        idByKey.set(k, id);
        styleById.set(id, st);
      }
      return id;
    }
    if (typeof raw === 'number' && styleById.has(raw)) return raw;
    throw new TypeError(`cannot resolve styleId from ${String(raw)}`);
  };
  return {
    styleById,
    idByKey,
    cloneState,
    resolveStyleId,
    loadSnapshot(snap) {
      styleById.clear();
      idByKey.clear();
      for (const [k, v] of snap.styleById) styleById.set(k, v);
      for (const [k, v] of snap.idByKey) idByKey.set(k, v);
      nextStyleId = snap.nextStyleId;
    },
    internStyle(raw) {
      const st = normalizeStyle(raw || {});
      const k = styleContentKey(st);
      if (!idByKey.has(k)) {
        const id = nextStyleId;
        nextStyleId += 1;
        idByKey.set(k, id);
        styleById.set(id, st);
      }
      return idByKey.get(k);
    },
  };
}

function refMapExternalKey(ref) {
  if (ref === undefined || ref === null || ref === ROOT_SENTINEL || ref === -1) return null;
  if (ref !== null && typeof ref === 'object') {
    if (ref.key !== undefined) return ref.key;
    if (ref.nodeKey !== undefined) return ref.nodeKey;
    return ref.id !== undefined ? ref.id : ref.nodeId;
  }
  return ref;
}

function refApplyPatchPureExternal(refModel, refStyles, patch) {
  const snap = refStyles.cloneState();
  try {
    const committedNodes = refModel.nodes;
    const nodes = new Map();
    for (const [k, n] of committedNodes) nodes.set(k, { ...n });
    const removedKeys = [];
    let ignoredMissingRemoveCount = 0;
    const explicitParent = new Map();

    const removeExternal = (ref) => {
      const key = refMapExternalKey(ref);
      if (key === null || key === undefined || !nodes.has(key)) {
        ignoredMissingRemoveCount += 1;
        return;
      }
      // Naive fixed-point descendant scan purely on external parentKey.
      const sub = new Set([key]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const [k, n] of nodes) {
          if (!sub.has(k) && n.parentKey !== null && sub.has(n.parentKey)) {
            sub.add(k);
            grew = true;
          }
        }
      }
      for (const k of sub) {
        if (nodes.has(k)) {
          nodes.delete(k);
          removedKeys.push(k);
          explicitParent.delete(k);
        }
      }
    };

    const upsert = (raw) => {
      const extKey = raw.key !== undefined ? raw.key : raw.id;
      const committed = committedNodes.get(extKey) || null;
      const prev = nodes.get(extKey) || null;
      let styleId = prev ? prev.styleId : (committed ? committed.styleId : refStyles.resolveStyleId(undefined, undefined));
      const styleRaw = raw.style !== undefined ? raw.style : (raw.computedStyle !== undefined ? raw.computedStyle : raw.styleId);
      if (styleRaw !== undefined) styleId = refStyles.resolveStyleId(styleRaw, styleId);

      let parentKey = prev ? prev.parentKey : (committed ? committed.parentKey : null);
      const hasParentField = Object.prototype.hasOwnProperty.call(raw, 'parentKey')
        || Object.prototype.hasOwnProperty.call(raw, 'parentId')
        || Object.prototype.hasOwnProperty.call(raw, 'parent')
        || Object.prototype.hasOwnProperty.call(raw, 'newParentId');
      if (hasParentField) {
        const rawParent = raw.parentKey !== undefined ? raw.parentKey
          : raw.parentId !== undefined ? raw.parentId
          : raw.newParentId !== undefined ? raw.newParentId : raw.parent;
        parentKey = refMapExternalKey(rawParent);
        if (parentKey === null || parentKey === undefined) explicitParent.delete(extKey);
        else explicitParent.set(extKey, parentKey);
      }
      const orderRaw = raw.order !== undefined ? raw.order : (raw.orderIndex !== undefined ? raw.orderIndex : undefined);
      const order = orderRaw !== undefined ? (Number(orderRaw) >>> 0) : (prev ? prev.order : (committed ? committed.order : 0));
      nodes.set(extKey, { key: extKey, parentKey, order, styleId });
    };

    for (const ref of patch.remove || patch.removeKeys || []) removeExternal(ref);
    const rawNodes = Array.isArray(patch.nodes) ? patch.nodes : [];
    for (const raw of rawNodes) {
      if (raw && raw.remove === true) removeExternal(raw.key);
      else upsert(raw);
    }
    const ops = Array.isArray(patch.ops) ? patch.ops : [];
    for (const op of ops) {
      const name = String(op.op || '').toLowerCase().replace(/_/g, '');
      const targetRef = op.key !== undefined ? op.key : op.nodeId;
      const key = refMapExternalKey(targetRef);
      if (name === 'setstyle') {
        const prev = nodes.get(key);
        if (!prev) throw new AuditKernelSessionError('ref SetStyle unknown', { code: 'UNKNOWN_NODE_KEY' });
        let st = {};
        if (op.style !== undefined) st = op.style;
        else if (op.styleId !== undefined && op.styleId !== null) {
          if (!refStyles.styleById.has(op.styleId)) throw new TypeError(`ref unknown styleId ${op.styleId}`);
          st = refStyles.styleById.get(op.styleId);
        }
        upsert({ key, style: st });
      } else if (name === 'movenode' || name === 'move') {
        const prev = nodes.get(key);
        if (!prev) throw new AuditKernelSessionError('ref Move unknown', { code: 'UNKNOWN_NODE_KEY' });
        const newParentRaw = op.parentKey !== undefined ? op.parentKey : (op.parentId !== undefined ? op.parentId : op.parent);
        const order = op.order === undefined ? prev.order : (Number(op.order) >>> 0);
        upsert({ key, parentKey: newParentRaw === undefined ? null : newParentRaw, order });
      } else if (name === 'removesubtree' || name === 'remove' || name === 'removenode') {
        removeExternal(targetRef);
      } else if (name === 'insertnode' || name === 'insert') {
        upsert(op.record || op.node || op);
      } else {
        throw new Error(`reference unsupported op ${name}`);
      }
    }

    for (const [nodeKey, parentKey] of explicitParent) {
      if (!nodes.has(nodeKey)) continue;
      if (parentKey !== null && parentKey !== undefined && parentKey !== nodeKey && !nodes.has(parentKey)) {
        throw new AuditKernelSessionError(`ref parent ${parentKey} missing`, { code: 'UNKNOWN_NODE_KEY' });
      }
    }

    const childrenMap = new Map();
    const roots = [];
    for (const [key, n] of nodes) {
      if (n.parentKey === null || n.parentKey === undefined || !nodes.has(n.parentKey) || n.parentKey === key) {
        n.parentKey = null;
        roots.push(key);
      } else {
        if (!childrenMap.has(n.parentKey)) childrenMap.set(n.parentKey, []);
        childrenMap.get(n.parentKey).push(key);
      }
    }
    roots.sort((a, b) => nodes.get(a).order - nodes.get(b).order);
    for (let pos = 0; pos < roots.length; pos += 1) nodes.get(roots[pos]).order = pos;

    // Reachability count from roots (naive, no kernelNodeId needed).
    const reachable = new Set();
    const stack = roots.slice();
    while (stack.length) {
      const cur = stack.pop();
      if (reachable.has(cur)) throw new AuditKernelSessionError('ref cycle', { code: 'CYCLE' });
      reachable.add(cur);
      const kids = childrenMap.get(cur) || [];
      for (const kid of kids) stack.push(kid);
    }
    if (reachable.size !== nodes.size) throw new AuditKernelSessionError('ref unreachable', { code: 'CYCLE' });

    return { ok: true, model: { nodes, removedKeys, ignoredMissingRemoveCount }, styleSnap: refStyles.cloneState() };
  } catch (err) {
    refStyles.loadSnapshot(snap);
    return { ok: false, err };
  }
}

test('② 5500-step random Remove/Move/SetStyle/RemoveSubtree + upsert fuzz over overlapping numeric keys (1..200) matches pure external-key reference every step', async (t) => {
  const rng = makeRng(0x20261225);
  const session = await createAuditKernelSession(wasmBytes());
  const cleanSession = await createAuditKernelSession(wasmBytes());
  const treeKey = 'fuzz-refspace';

  // Non-contiguous shuffled numeric external keys in 1..200.
  const pool = shuffleInPlace(Array.from({ length: 200 }, (_, i) => i + 1), rng);
  const activePool = pool.slice(0, 150); // 150 distinct external keys inside 1..200
  const stylePool = [
    { display: 'block', width: '60px', height: '20px' },
    { display: 'block', width: '80px', height: '24px' },
    { display: 'block', width: '110px', height: '30px' },
    { display: 'block', width: '45px', height: '18px', marginLeft: '2px' },
    { display: 'block', width: '95px', height: '28px' },
  ];

  const refStyles = createReferenceStyleRegistry();
  const knownStyleIds = [];
  for (const st of stylePool) {
    const s = session._registerStyle(st);
    assert.equal(refStyles.internStyle(st), s.id);
    knownStyleIds.push(s.id);
  }

  const initialNodes = [];
  const rootKey = activePool[0];
  initialNodes.push({ key: rootKey, parentKey: null, order: 0, tag: 'div', style: stylePool[0] });
  for (let i = 1; i < 90; i += 1) {
    const parent = i < 10 ? rootKey : initialNodes[randInt(rng, i)].key;
    initialNodes.push({
      key: activePool[i],
      parentKey: parent,
      order: i,
      tag: 'div',
      style: stylePool[i % stylePool.length],
    });
  }
  assert.equal(session.mountTree(treeKey, { viewport: { width: 900, height: 900, dpr: 1 }, nodes: initialNodes }).status, AUDIT_STATUS_OK);

  const refModel = { nodes: new Map() };
  for (const n of initialNodes) {
    // Build reference via initial mount node states so styleId/order/parentKey match committed mount model.
    const sn = session._trees.get(treeKey).nodes.get(n.key);
    refModel.nodes.set(n.key, { key: n.key, parentKey: sn.parentKey, order: sn.order, styleId: sn.styleId });
  }
  // Sync reference style registry with initial mount (mount interned the same styles already registered above).
  for (const n of initialNodes) {
    const sid = session._trees.get(treeKey).nodes.get(n.key).styleId;
    assert.ok(refStyles.styleById.has(sid));
  }
  assert.equal(session._stylesById.size, refStyles.styleById.size, 'initial style intern count matches');

  const counts = { remove: 0, removeSubtree: 0, move: 0, setStyle: 0, insert: 0, faultRollback: 0, ignoredRemoves: 0 };
  const STEPS = 5500;

  const isDescendantInRef = (candidateAncestor, nodeKey) => {
    let cur = nodeKey;
    let guard = 0;
    while (cur !== null && cur !== undefined && guard < refModel.nodes.size + 2) {
      if (cur === candidateAncestor) return true;
      const n = refModel.nodes.get(cur);
      cur = n ? n.parentKey : null;
      guard += 1;
    }
    return false;
  };

  for (let step = 0; step < STEPS; step += 1) {
    const liveKeys = Array.from(refModel.nodes.keys());
    const nonNullParents = liveKeys.filter((k) => refModel.nodes.get(k).parentKey !== null);
    const deadPoolKeys = activePool.filter((k) => !refModel.nodes.has(k));
    const patch = {};
    const ops = [];
    const nodesPatch = [];

    // Replenish nodes from external 1..200 pool if tree shrinks so churn never stalls at tiny sizes.
    if (refModel.nodes.size < 45 && deadPoolKeys.length > 0) {
      const insertCount = Math.min(deadPoolKeys.length, 15 + randInt(rng, 25));
      for (let i = 0; i < insertCount; i += 1) {
        const k = deadPoolKeys[i];
        const pk = liveKeys.length && rng() < 0.8 ? pick(rng, liveKeys) : null;
        // Avoid creating too-deep chains: only use root or shallow parents.
        const safePk = pk !== null && refModel.nodes.get(pk) && refModel.nodes.get(pk).parentKey !== null && rng() < 0.5
          ? (refModel.nodes.get(pk).parentKey ?? null)
          : pk;
        nodesPatch.push({
          key: k,
          parentKey: safePk,
          order: step * 1000 + i, // distinct large order to avoid tie ambiguity in reference
          tag: 'div',
          style: pick(rng, stylePool),
        });
        counts.insert += 1;
      }
      liveKeys.push(...nodesPatch.map((n) => n.key));
    }

    const actionCount = 1 + randInt(rng, 3);
    for (let a = 0; a < actionCount; a += 1) {
      const kind = randInt(rng, 10);
      const currentLive = Array.from(refModel.nodes.keys());
      if (kind <= 1) {
        // patch.remove / removeKeys: mix live keys, their descendants, missing keys (colliding with kernelNodeIds), duplicates.
        const list = [];
        const rmN = 1 + randInt(rng, 4);
        for (let j = 0; j < rmN; j += 1) {
          const r = randInt(rng, 10);
          if (r < 5 && currentLive.length) list.push(pick(rng, currentLive));
          else if (r < 8) list.push(1 + randInt(rng, 200)); // arbitrary external numeric key in overlap band
          else if (deadPoolKeys.length) list.push(pick(rng, deadPoolKeys));
          else list.push(pick(rng, activePool));
        }
        if (rng() < 0.5) patch.remove = list;
        else patch.removeKeys = list;
        counts.remove += 1;
      } else if (kind === 2 || kind === 3) {
        // Move via ops MoveNode or patch.nodes parentKey (valid non-cyclic parents most of the time; occasional dead parent for fault injection).
        const target = currentLive.length ? pick(rng, currentLive) : pick(rng, activePool);
        const allowFault = rng() < 0.06;
        let newParent;
        if (allowFault && deadPoolKeys.length) newParent = pick(rng, deadPoolKeys);
        else {
          const candidates = currentLive.filter((p) => p !== target && !isDescendantInRef(target, p));
          newParent = candidates.length && rng() < 0.85 ? pick(rng, candidates) : null;
        }
        const order = (step + 1) * 100 + a * 10 + randInt(rng, 5);
        if (rng() < 0.6) {
          ops.push({ op: 'MoveNode', [rng() < 0.5 ? 'nodeId' : 'key']: target, [rng() < 0.7 ? 'parentKey' : 'parentId']: newParent, order });
        } else {
          nodesPatch.push({ key: target, parentKey: newParent, order, style: pick(rng, stylePool) });
        }
        counts.move += 1;
      } else if (kind === 4 || kind === 5) {
        // SetStyle on live or occasionally stale external numeric key.
        const allowMissing = rng() < 0.06 && deadPoolKeys.length > 0;
        const target = allowMissing ? pick(rng, deadPoolKeys) : (currentLive.length ? pick(rng, currentLive) : pick(rng, activePool));
        if (rng() < 0.75) ops.push({ op: 'SetStyle', [rng() < 0.5 ? 'key' : 'nodeId']: target, style: pick(rng, stylePool) });
        else if (rng() < 0.8) ops.push({ op: 'SetStyle', key: target, styleId: pick(rng, knownStyleIds) });
        else nodesPatch.push({ key: target, style: pick(rng, stylePool) });
        counts.setStyle += 1;
      } else if (kind === 6 || kind === 7) {
        // RemoveSubtree / RemoveNode / Remove op.
        const target = currentLive.length && rng() < 0.85 ? pick(rng, currentLive) : pick(rng, activePool);
        const opName = kind === 6 ? 'RemoveSubtree' : (kind === 7 && rng() < 0.5 ? 'RemoveNode' : 'Remove');
        ops.push({ op: opName, [rng() < 0.5 ? 'nodeId' : 'key']: target });
        counts.removeSubtree += 1;
      } else if (kind === 8 && nonNullParents.length) {
        // Remove a child subtree root and immediately try SetStyle on one of its descendants (descendant now missing, may collide with kernelNodeId).
        const victim = pick(rng, nonNullParents);
        ops.push({ op: 'RemoveSubtree', nodeId: victim });
        ops.push({ op: 'SetStyle', key: victim, style: pick(rng, stylePool) }); // victim itself just removed -> must throw & roll back atomically!
        counts.setStyle += 1;
      } else {
        // Plain upsert on existing node.
        if (currentLive.length) {
          nodesPatch.push({ key: pick(rng, currentLive), style: pick(rng, stylePool) });
          counts.setStyle += 1;
        }
      }
    }

    if (nodesPatch.length) patch.nodes = nodesPatch;
    if (ops.length) patch.ops = ops;

    // Advance reference on a clone of refModel + rollback-able style registry snapshot.
    const prevRefNodes = refModel.nodes;
    const trialModel = { nodes: new Map() };
    for (const [k, n] of prevRefNodes) trialModel.nodes.set(k, { ...n });
    const refResult = refApplyPatchPureExternal(trialModel, refStyles, patch);
    const sessionBefore = refResult.ok ? null : captureSessionState(session, treeKey);

    if (!refResult.ok) {
      let threw = null;
      try {
        session.updateDelta(treeKey, patch);
      } catch (err) {
        threw = err;
      }
      assert.ok(threw, `step ${step}: expected throw matching reference (${refResult.err.message}), got success; patch=${JSON.stringify(patch)}`);
      if (refResult.err instanceof TypeError) assert.ok(threw instanceof TypeError, `step ${step}: expected TypeError, got ${threw}`);
      else assert.equal(threw.code, refResult.err.code, `step ${step}: error code mismatch; patch=${JSON.stringify(patch)}`);
      assertSessionUnchanged(session, treeKey, sessionBefore, `step ${step} fault rollback`);
      counts.faultRollback += 1;
      refModel.nodes = prevRefNodes;
      continue;
    }

    refModel.nodes = refResult.model.nodes;
    const res = session.updateDelta(treeKey, patch);
    assert.equal(res.status, AUDIT_STATUS_OK, `step ${step}: status=${res.status} resync=${res.resyncRecovered} patch=${JSON.stringify(patch)}`);
    const rec = session._trees.get(treeKey);

    assert.equal(rec.nodes.size, refModel.nodes.size, `step ${step}: surviving size mismatch`);
    assert.equal(res.boxCount, refModel.nodes.size, `step ${step}: kernel boxCount mismatch`);
    assert.equal(res.boxesSoA.nodeKeys.length, refModel.nodes.size);
    assert.deepEqual(sortedNums(res.boxesSoA.nodeKeys), sortedNums(Array.from(refModel.nodes.keys())), `step ${step}: Rust SoA nodeKeys must equal external live keys`);
    assert.deepEqual(sortedNums(rec.nodes.keys()), sortedNums(Array.from(refModel.nodes.keys())), `step ${step}: JS live keys mismatch`);

    for (const [key, rn] of refModel.nodes) {
      const n = rec.nodes.get(key);
      assert.ok(n, `step ${step}: missing node key ${key}`);
      assert.equal(n.parentKey, rn.parentKey, `step ${step}: node ${key} parentKey`);
      assert.equal(n.order, rn.order, `step ${step}: node ${key} order`);
      assert.equal(n.styleId, rn.styleId, `step ${step}: node ${key} styleId`);
    }
    assertLiveBijection(rec);
    assert.deepEqual(sortedNums(rec.lastRemovedKeys), sortedNums(refResult.model.removedKeys), `step ${step}: removedKeys multiset vs reference`);
    assert.equal(rec.lastIgnoredMissingRemoveCount, refResult.model.ignoredMissingRemoveCount, `step ${step}: ignoredMissingRemoveCount`);
    assert.equal(session._stylesById.size, refStyles.styleById.size, `step ${step}: interned style count must match reference (no leaks/drift)`);

    counts.ignoredRemoves += refResult.model.ignoredMissingRemoveCount;

    // Periodic clean Full geometry equivalence against pure reference model.
    if (step % 250 === 249 && refModel.nodes.size > 0) {
      const mainOrder = rec.orderedNodes.map((n) => n.key);
      const orderIdx = new Map(mainOrder.map((k, i) => [k, i]));
      const cleanDesc = Array.from(refModel.nodes.values())
        .map((n) => ({ key: n.key, parentKey: n.parentKey, order: n.order, tag: 'div', style: refStyles.styleById.get(n.styleId) }))
        .sort((a, b) => orderIdx.get(a.key) - orderIdx.get(b.key));
      const full = cleanSession.mountTree('clean-ref', { viewport: { width: 900, height: 900, dpr: 1 }, nodes: cleanDesc });
      assert.equal(full.status, AUDIT_STATUS_OK, `step ${step}: clean Full status`);
      const err = maxRectDiff(rectsByKey(res), rectsByKey(full));
      assert.ok(err <= 0.05, `step ${step}: delta vs Clean Full geometry maxErr=${err}px`);
    }
  }

  t.diagnostic(`5500-step external-key overlap fuzz summary: ${JSON.stringify({ ...counts, finalLiveNodes: refModel.nodes.size, maxKernelNodeId: session._trees.get(treeKey).nextKernelNodeId - 1 })}`);
  assert.ok(STEPS >= 5000);
  assert.ok(counts.remove >= 1000, 'sufficient Remove ops exercised');
  assert.ok(counts.move >= 1000, 'sufficient Move ops exercised');
  assert.ok(counts.setStyle >= 1000, 'sufficient SetStyle ops exercised');
  assert.ok(counts.removeSubtree >= 1000, 'sufficient RemoveSubtree/RemoveNode ops exercised');
  assert.ok(counts.faultRollback >= 50, 'fault-injection atomic rollbacks exercised inside fuzz');
  assert.ok(session._trees.get(treeKey).nextKernelNodeId > 200, 'kernelNodeId high-water grew past external key band 1..200');

  session.disposeAll();
  cleanSession.disposeAll();
});

test('③ cascade removal performance: 2000-node chain / wide tree subtree deletes stay linear and < 50ms min-of-3', async (t) => {
  const session = await createAuditKernelSession(wasmBytes());
  const rng = makeRng(0x13572468);

  // Build synthetic 2000-node chain record with non-topological Map insertion order and overlapping numeric keys.
  const n = 2000;
  const chainEntries = [];
  for (let i = 0; i < n; i += 1) {
    const key = i * 2 + 1; // odd external keys 1..3999; parents at even or non-adjacent numbers
    chainEntries.push({
      key,
      kernelNodeId: i + 1,
      parentKey: i === 0 ? null : (i - 1) * 2 + 1,
      order: 0,
      styleId: 1,
    });
  }
  const shuffledEntries = shuffleInPlace(chainEntries.slice(), rng);
  const makeChainRecord = () => {
    const nodes = new Map(shuffledEntries.map((e) => [e.key, { ...e }]));
    const nodeIdByKey = new Map();
    const keyByNodeId = new Map();
    for (const e of chainEntries) {
      nodeIdByKey.set(e.key, e.kernelNodeId);
      keyByNodeId.set(e.kernelNodeId, e.key);
    }
    return {
      nodes,
      nodeIdByKey,
      keyByNodeId,
      nextKernelNodeId: n + 1,
      viewport: { width: 800, height: 600, dpr: 1 },
      live: true,
      hasMountedOnce: true,
    };
  };
  const chainRec = makeChainRecord();

  // 20 independent chains x 100 depth = 2000 nodes, 200 interleaved subtree removals (legacy min-of-3 measured ~47ms).
  const forestNodes = new Map();
  const forestN2k = new Map();
  const forestK2n = new Map();
  for (let i = 0; i < n; i += 1) {
    const id = i + 1;
    const d = Math.floor(i / 20);
    const c = i % 20;
    const pk = d === 0 ? null : ((d - 1) * 20 + c);
    forestNodes.set(i, { key: i, kernelNodeId: id, parentKey: pk, order: 0, styleId: 1 });
    forestN2k.set(i, id);
    forestK2n.set(id, i);
  }
  const forestRec = { nodes: forestNodes, nodeIdByKey: forestN2k, keyByNodeId: forestK2n, nextKernelNodeId: n + 1, viewport: { width: 800, height: 600, dpr: 1 }, live: true, hasMountedOnce: true };
  const interleavedRemove = [];
  for (let round = 0; round < 10; round += 1) {
    for (let c = 0; c < 20; c += 1) interleavedRemove.push((5 + round * 9) * 20 + c);
  }

  const shuffledAllKeys = shuffleInPlace(Array.from({ length: n }, (_, i) => i * 2 + 1), rng);

  // Warmup outside timed samples.
  session._applyPatchToModel(chainRec, { remove: [3] });
  session._applyPatchToModel(forestRec, { remove: interleavedRemove });

  const minOf3 = (fn) => {
    const samples = [];
    for (let i = 0; i < 3; i += 1) {
      const t0 = performance.now();
      fn();
      samples.push(performance.now() - t0);
    }
    return { min: Math.min(...samples), samples };
  };

  const chainRoot = minOf3(() => {
    const m = session._applyPatchToModel(chainRec, { remove: [3, 5, 7, 1] });
    assert.equal(m.nodes.size, 0, 'removing key 1 cascades through entire 2000 chain (plus overlapping numeric keys must not matter)');
  });

  const chainShuffledAll = minOf3(() => {
    const m = session._applyPatchToModel(chainRec, { remove: shuffledAllKeys });
    assert.equal(m.nodes.size, 0);
    assert.equal(m.removedKeys.length, n);
  });

  const forestInterleaved = minOf3(() => {
    session._applyPatchToModel(forestRec, { remove: interleavedRemove });
  });

  // Wide real-wasm end-to-end updateDelta subtree removal with parent+descendant numeric external keys overlapping kernelNodeIds.
  const wn = [{ key: 50, style: { display: 'block', width: '800px' } }];
  for (let i = 0; i < 40; i += 1) {
    wn.push({ key: 51 + i, parentKey: 50, style: { display: 'block', width: '200px' } });
    for (let j = 0; j < 49; j += 1) wn.push({ key: 200 + i * 50 + j, parentKey: 51 + i, style: { width: '20px', height: '10px' } });
  }
  shuffleInPlace(wn, rng);
  assert.equal(session.mountTree('wide-perf', { viewport: { width: 800, height: 600, dpr: 1 }, nodes: wn }).status, AUDIT_STATUS_OK);
  const wideRemove = [];
  for (let i = 0; i < 20; i += 1) wideRemove.push(51 + i * 2, 200 + i * 2 * 50 + 3); // 20 roots + 20 descendants inside them

  const wideDeltaSamples = [];
  session.mountTree('wide-perf', { viewport: { width: 800, height: 600, dpr: 1 }, nodes: wn });
  session.updateDelta('wide-perf', { remove: [51] }); // warmup
  for (let i = 0; i < 3; i += 1) {
    session.mountTree('wide-perf', { viewport: { width: 800, height: 600, dpr: 1 }, nodes: wn });
    const t0 = performance.now();
    const res = session.updateDelta('wide-perf', { remove: wideRemove });
    wideDeltaSamples.push(performance.now() - t0);
    assert.equal(res.status, AUDIT_STATUS_OK);
    assert.equal(res.boxCount, 2001 - 20 * 50, '20 removed subtrees of 50 nodes each deleted, colliding numeric keys of other subtrees preserved');
  }
  const wideWasmMin = Math.min(...wideDeltaSamples);

  const summary = {
    chainRootRemoveMs: Number(chainRoot.min.toFixed(3)),
    chainShuffledAll2000Ms: Number(chainShuffledAll.min.toFixed(3)),
    forestInterleaved200Ms: Number(forestInterleaved.min.toFixed(3)),
    wideRealWasmUpdateDeltaMs: Number(wideWasmMin.toFixed(3)),
  };
  t.diagnostic(`2000-node cascade min-of-3 timings: ${JSON.stringify(summary)}`);

  assert.ok(chainRoot.min < 50, `2000 chain root remove min-of-3 ${chainRoot.min.toFixed(2)}ms must be < 50ms`);
  assert.ok(chainShuffledAll.min < 50, `2000 chain shuffled remove min-of-3 ${chainShuffledAll.min.toFixed(2)}ms must be < 50ms`);
  assert.ok(forestInterleaved.min < 50, `interleaved 200 removes min-of-3 ${forestInterleaved.min.toFixed(2)}ms must be < 50ms`);
  assert.ok(wideWasmMin < 50, `real wasm wide updateDelta remove min-of-3 ${wideWasmMin.toFixed(2)}ms must be < 50ms`);

  session.disposeAll();
});

test('④ fault injection: mid-patch throws and non-OK wasm results roll back model, bidirectional maps, interns and wasm view atomically', async (t) => {
  const session = await createAuditKernelSession(wasmBytes());
  const treeKey = 'atomic';
  const baseDesc = () => ({
    viewport: { width: 600, height: 400, dpr: 1 },
    nodes: [
      { key: 'r1', style: { display: 'block', width: '300px', height: '100px' } },
      { key: 'a', parentKey: 'r1', order: 0, style: { width: '80px', height: '20px' }, text: 'alpha', advances: [10, 10, 10, 10, 10] },
      { key: 'b', parentKey: 'r1', order: 1, style: { width: '70px', height: '20px' } },
      { key: 'r2', style: { display: 'block', width: '200px', height: '80px' } },
      { key: 'c', parentKey: 'r2', order: 0, style: { width: '50px', height: '20px' } },
      { key: 'd', parentKey: 'r2', order: 1, style: { width: '60px', height: '20px' } },
    ],
  });

  try {
    assert.equal(session.mountTree(treeKey, baseDesc()).status, AUDIT_STATUS_OK);

    const scenarios = [
      {
        name: '5th node invalid parent after valid upserts/inserts/moves with brand-new styles',
        expected: (err) => err instanceof AuditKernelSessionError && err.code === 'UNKNOWN_NODE_KEY',
        patch: {
          nodes: [
            { key: 'a', style: { width: '135px', height: '22px', marginLeft: '3px' }, text: 'new text', advances: [9, 9, 9, 9, 9, 9, 9, 9] },
            { key: 'brand-new-1', parentKey: 'r2', style: { width: '31px', height: '11px', paddingLeft: '2px' } },
            { key: 'b', parentKey: 'r2', order: 2, style: { width: '140px', height: '33px' } },
            { key: 'brand-new-2', parentKey: 'brand-new-1', style: { width: '12px', height: '9px' } },
            { key: 'failing-5th', parentKey: 'nonexistent-parent-key', style: { width: '77px', height: '19px' } },
          ],
        },
      },
      {
        name: 'ops remove + move then unknown styleId',
        expected: (err) => err instanceof TypeError,
        patch: {
          ops: [
            { op: 'RemoveSubtree', nodeId: 'r1' }, // removes a and b too
            { op: 'MoveNode', key: 'd', parentKey: 'r2', order: 0 },
            { op: 'SetStyle', key: 'c', style: { width: '199px' } },
            { op: 'SetStyle', key: 'c', styleId: 987654 },
          ],
        },
      },
      {
        name: 'numeric external collision on 5th op after valid ops',
        expected: (err) => err instanceof AuditKernelSessionError && err.code === 'UNKNOWN_NODE_KEY',
        patch: {
          remove: ['r1'],
          ops: [
            { op: 'SetStyle', key: 'c', style: { width: '121px' } },
            { op: 'InsertNode', record: { key: 'tmp-x', parentKey: 'r2', style: { width: '33px', height: '10px' } } },
            { op: 'MoveNode', key: 'tmp-x', parentKey: 'd', order: 0 },
            { op: 'SetStyle', nodeId: 1, style: { width: '500px' } }, // external key 1 missing; kernelNodeId 1 is 'r1' (already removed in working model)
          ],
        },
      },
      {
        name: 'cycle injection A<->B in ops',
        expected: (err) => err instanceof AuditKernelSessionError && err.code === 'CYCLE',
        patch: {
          ops: [
            { op: 'SetStyle', key: 'a', style: { width: '300px' } },
            { op: 'MoveNode', key: 'a', parentKey: 'b', order: 0 },
            { op: 'MoveNode', key: 'b', parentKey: 'a', order: 0 },
          ],
        },
      },
      {
        name: 'SetChildrenOrder with missing child after partial reorder',
        expected: (err) => err instanceof AuditKernelSessionError && err.code === 'UNKNOWN_NODE_KEY',
        patch: {
          ops: [
            { op: 'SetChildrenOrder', parentKey: 'r1', childKeys: ['b', 'a'] },
            { op: 'SetChildrenOrder', parentKey: 'r1', childKeys: ['a', 'definitely-missing-child'] },
          ],
        },
      },
    ];

    for (const sc of scenarios) {
      // Re-establish clean committed baseline before each scenario.
      assert.equal(session.mountTree(treeKey, baseDesc()).status, AUDIT_STATUS_OK);
      const before = captureSessionState(session, treeKey);
      assert.throws(() => session.updateDelta(treeKey, sc.patch), sc.expected, sc.name);
      assertSessionUnchanged(session, treeKey, before, `scenario '${sc.name}'`);

      // Follow-up normal Delta must succeed immediately without Full self-heal (Rust session untouched by JS validation throw).
      const okDelta = session.updateDelta(treeKey, { nodes: [{ key: 'c', style: { width: '88px', height: '20px' } }] });
      assert.equal(okDelta.status, AUDIT_STATUS_OK, `${sc.name}: follow-up delta status`);
      assert.equal(okDelta.kind, 'delta', `${sc.name}: must stay Delta (Rust session not poisoned)`);
      assert.equal(okDelta.resyncRecovered, false);
      assert.equal(okDelta.boxCount, 6, `${sc.name}: no partial remove committed in Rust`);
      assert.equal(okDelta.boxesSoA.w[okDelta.boxesSoA.nodeKeys.indexOf('c')], 88);
      assertLiveBijection(session._trees.get(treeKey));
    }

    // Direct _applyPatchToModel fault injection also rolls back intern tables and leaves record untouched.
    {
      assert.equal(session.mountTree(treeKey, baseDesc()).status, AUDIT_STATUS_OK);
      const before = captureSessionState(session, treeKey);
      const rec = session._trees.get(treeKey);
      assert.throws(() => session._applyPatchToModel(rec, {
        nodes: [
          { key: 'fresh-a', parentKey: 'r1', style: { width: '17px', height: '11px', borderLeftWidth: '1px' } },
          { key: 'fresh-b', parentKey: 'missing-parent-xyz', style: { width: '19px', height: '12px' } },
        ],
      }), (err) => err instanceof AuditKernelSessionError && err.code === 'UNKNOWN_NODE_KEY');
      assertSessionUnchanged(session, treeKey, before, 'direct _applyPatchToModel throw');
    }

    // Same-batch insert-then-remove must NOT emit REMOVE for never-committed kernelNodeIds (would be Rust status 2).
    {
      const r = session.updateDelta(treeKey, {
        nodes: [{ key: 'ephemeral', parentKey: 'r1', style: { width: '25px', height: '12px' } }],
      });
      assert.equal(r.status, AUDIT_STATUS_OK);
      const m = session._applyPatchToModel(session._trees.get(treeKey), {
        nodes: [{ key: 'ephemeral2', parentKey: 'r1', style: { width: '25px', height: '12px' } }],
        ops: [{ op: 'RemoveNode', key: 'ephemeral2' }],
      });
      assert.equal(m.removedKernelIds.length, 0, 'never-committed node produces zero REMOVE records');
      const r2 = session.updateDelta(treeKey, {
        nodes: [{ key: 'ephemeral3', parentKey: 'r1', style: { width: '25px', height: '12px' } }],
        ops: [{ op: 'RemoveNode', key: 'ephemeral3' }],
      });
      assert.equal(r2.status, AUDIT_STATUS_OK);
      assert.equal(r2.resyncRecovered, false, 'insert+remove same batch runs pure Delta without protocol-error resync');
      assert.equal(r2.boxCount, 7);
      assert.ok(!session._trees.get(treeKey).nodes.has('ephemeral3'));
    }

    // Non-OK wasm result with autoResync=false: model maps stay at committed pre-patch snapshot; later Full/Delta recovers cleanly.
    {
      assert.equal(session.mountTree(treeKey, baseDesc()).status, AUDIT_STATUS_OK);
      const before = captureSessionState(session, treeKey);
      const realApi = session.exports;
      let injectedCalls = 0;
      session.exports = {
        ...realApi,
        audit_step: (sid, kind, count, w, h) => {
          if (kind === 1 && injectedCalls === 0) {
            injectedCalls += 1;
            return 2; // PROTOCOL_ERROR from wasm delta
          }
          return realApi.audit_step(sid, kind, count, w, h);
        },
      };
      const failed = session.updateDelta(treeKey, {
        nodes: [{ key: 'c', style: { width: '155px', height: '20px' } }, { key: 'uncommitted-style-node', parentKey: 'r1', style: { width: '61px', height: '13px' } }],
      }, { autoResync: false });
      session.exports = realApi;
      assert.equal(failed.status, 2, 'real wasm PROTOCOL_ERROR(2) passes through with needsFull (M180: no longer rewritten to RESYNC(1))');
      assert.equal(failed.needsFull, true);
      const afterFailRec = session._trees.get(treeKey);
      assert.equal(afterFailRec.nodes, before.refs.nodesMap);
      assert.equal(afterFailRec.nodeIdByKey, before.refs.n2kMap);
      assert.equal(afterFailRec.keyByNodeId, before.refs.k2nMap);
      assert.equal(afterFailRec.live, false, 'non-OK wasm delta marks needsFull via record.live=false');
      assertModelSnapshotEqual(modelSnapshot(afterFailRec), { ...before.model, live: false }, 'non-OK wasm delta must not commit model Maps/mappings');
      assert.equal(session.sessionInfo(treeKey).internedStyleCount, before.styleInternCount, 'uncommitted styles rolled back on non-OK wasm result');
      assert.equal(session._textIds.size, before.textInternCount, 'uncommitted text bundles rolled back on non-OK wasm result');

      // Next updateDelta triggers Full self-heal to the new patch cleanly (previously failed patch not committed).
      const healed = session.updateDelta(treeKey, { nodes: [{ key: 'd', style: { width: '99px', height: '20px' } }] });
      assert.equal(healed.status, AUDIT_STATUS_OK);
      assert.equal(healed.boxCount, 6, 'failed patch nodes must not leak into recovery Full');
      assert.equal(healed.boxesSoA.w[healed.boxesSoA.nodeKeys.indexOf('d')], 99);
      assert.equal(healed.boxesSoA.w[healed.boxesSoA.nodeKeys.indexOf('c')], 50, 'failed patch style on c rolled back');
      assertLiveBijection(afterFailRec);
    }

    t.diagnostic(`fault-injection atomicity scenarios passed: ${scenarios.length} JS throw + direct _applyPatchToModel + insert/remove same batch + non-OK wasm rollback & recovery`);
  } finally {
    session.disposeAll();
  }
});

test('session.mjs hygiene: pure LF, zero node: imports, zero non-browser globals/encoders', () => {
  const raw = readFileSync(SESSION_PATH, 'utf8');
  assert.equal(raw.includes('\r'), false, 'session.mjs must be pure LF');
  assert.equal(/(?:\bfrom|\bimport)\s*\(?\s*['"]node:/.test(raw), false, 'no node: imports');
  for (const token of ['window', 'document', 'process', 'Date.now', 'Math.random', 'eval(', 'new Function', 'TextEncoder', 'TextDecoder']) {
    assert.equal(raw.includes(token), false, `session.mjs must not contain ${token}`);
  }
});

test('P1 R2: tag UTF-8 encoding replaces lone surrogates with U+FFFD and matches standard UTF-8 on boundary cases', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const stdEncoder = new TextEncoder();
  try {
    const encodeTagViaRealPath = (tag) => {
      const records = session._buildFullRecords({
        orderedNodes: [{
          key: 't',
          tag,
          parentKey: null,
          kernelNodeId: 1,
          styleId: 1,
          order: 0,
          intrinsic: null,
          firstLine: null,
          colSpan: 1,
          rowSpan: 1,
          transformContainingBlock: false,
        }],
      });
      const rec = records[0];
      return Uint8Array.from(session._auxScratch.subarray(rec.tagOff, rec.tagOff + rec.tagLen));
    };

    const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const fixedStrings = [
      '', '\u0000', '\u007f', '\u0080', '\u07ff', '\u0800', '\ud7ff', '\ue000', '\uffff', '\ufffd',
      '\uD800', '\uDC00', '\uDFFF', '\uDBFF',
      '\uD800\uDC00', '\uDC00\uD800', '\uD800\uD800\uDC00', '\uD800\uD800', '\uDC00\uDC00',
      'a\uD800b\uDC00c', 'di\uD800v', 'a\uDC00b', '😀', '😀\uD800', '\uDC00😀',
      String.fromCharCode(0xd800, 0xdfff), String.fromCharCode(0xdbff, 0xdc00), String.fromCharCode(0xdbff, 0xdfff),
    ];
    const alphabet = [0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0xfffd];
    for (const a of alphabet) {
      for (const b of alphabet) fixedStrings.push(String.fromCharCode(a, b));
    }
    for (const a of alphabet) {
      for (const b of alphabet) {
        for (const c of alphabet) fixedStrings.push(String.fromCharCode(a, b, c));
      }
    }
    for (const s of fixedStrings) {
      const got = encodeTagViaRealPath(s);
      const expected = stdEncoder.encode(s);
      assert.ok(
        Buffer.from(got).equals(Buffer.from(expected)),
        `tag UTF-8 mismatch for ${JSON.stringify(s)}: got ${hex(got)} expected ${hex(expected)}`,
      );
    }

    assert.deepEqual(Array.from(encodeTagViaRealPath('\uD800')), [0xef, 0xbf, 0xbd]);
    assert.deepEqual(Array.from(encodeTagViaRealPath('\uDC00')), [0xef, 0xbf, 0xbd]);
    assert.deepEqual(Array.from(encodeTagViaRealPath('\uD800\uDC00')), [0xf0, 0x90, 0x80, 0x80], 'valid surrogate pair must stay one supplementary code point');
    assert.deepEqual(Array.from(encodeTagViaRealPath('\uDC00\uD800')), [0xef, 0xbf, 0xbd, 0xef, 0xbf, 0xbd]);
    assert.deepEqual(Array.from(encodeTagViaRealPath('\uD800\uD800\uDC00')), [0xef, 0xbf, 0xbd, 0xf0, 0x90, 0x80, 0x80]);
    assert.deepEqual(Array.from(encodeTagViaRealPath('😀')), [0xf0, 0x9f, 0x98, 0x80], 'emoji must stay 4-byte UTF-8, never two U+FFFD');
  } finally {
    session.disposeAll();
  }
});

test('P1 R2 real wasm: lone surrogate tags succeed in mountTree and updateDelta without box loss or extra resync; emoji tag intact', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const clean = await createAuditKernelSession(wasmBytes());
  try {
    for (let i = 0; i < 3; i += 1) {
      const tag = ['\uD800', '\uDC00', 'a\uD800b\uDC00c'][i];
      const res = session.mountTree(`lone-${i}`, {
        viewport: { width: 400, height: 300, dpr: 1 },
        nodes: [
          { key: 'root', tag, style: { display: 'block', width: '120px', height: '40px' } },
          { key: 'kid', parentKey: 'root', tag: 'div', style: { display: 'block', width: '50px', height: '20px' } },
        ],
      });
      assert.equal(res.status, AUDIT_STATUS_OK, `mountTree tag ${JSON.stringify(tag)} status`);
      assert.equal(res.boxCount, 2, 'both boxes present');
      const rootIdx = res.boxesSoA.nodeKeys.indexOf('root');
      assert.ok(rootIdx >= 0);
      assert.equal(res.boxesSoA.w[rootIdx], 120);
      assert.equal(res.boxesSoA.w[res.boxesSoA.nodeKeys.indexOf('kid')], 50);
      assert.equal(session.sessionInfo(`lone-${i}`).live, true);
    }

    const combined = session.mountTree('lone-all', {
      viewport: { width: 400, height: 300, dpr: 1 },
      nodes: [
        { key: 'r', tag: 'div', style: { display: 'block', width: '200px' } },
        { key: 't1', parentKey: 'r', tag: '\uD800', style: { width: '40px', height: '10px' } },
        { key: 't2', parentKey: 'r', tag: '\uDC00', style: { width: '50px', height: '10px' } },
        { key: 't3', parentKey: 'r', tag: 'a\uD800b\uDC00c', style: { width: '60px', height: '10px' } },
        { key: 'emoji', parentKey: 'r', tag: '😀', style: { width: '70px', height: '10px' } },
      ],
    });
    assert.equal(combined.status, AUDIT_STATUS_OK);
    assert.equal(combined.boxCount, 5);

    const viewport = { width: 400, height: 300, dpr: 1 };
    assert.equal(session.mountTree('upd-tag', {
      viewport,
      nodes: [
        { key: 'root', tag: 'div', style: { display: 'block', width: '300px', height: '100px' } },
        { key: 'a', parentKey: 'root', tag: 'div', style: { display: 'block', width: '80px', height: '20px' } },
        { key: 'b', parentKey: 'root', tag: 'div', style: { display: 'block', width: '60px', height: '20px' } },
      ],
    }).status, AUDIT_STATUS_OK);

    const r = session.updateDelta('upd-tag', { nodes: [{ key: 'a', tag: 'di\uD800v' }] });
    assert.equal(r.status, AUDIT_STATUS_OK, `updateDelta lone surrogate tag status=${r.status}`);
    assert.equal(r.boxCount, 3, 'boxCount > 0 and all 3 boxes retained, no empty frame');
    assert.equal(r.boxCount > 0, true);
    assert.equal(r.kind, 'delta', 'valid UTF-8 tag runs pure Delta instead of failing into Full');
    assert.equal(r.resyncRecovered, false, 'no extra Full self-heal triggered');
    assert.equal(r.needsFull, false);
    assert.equal(session.sessionInfo('upd-tag').live, true);

    const cleanFull = clean.mountTree('clean-tag-fffd', {
      viewport,
      nodes: [
        { key: 'root', tag: 'div', style: { display: 'block', width: '300px', height: '100px' } },
        { key: 'a', parentKey: 'root', tag: 'di\uFFFDv', style: { display: 'block', width: '80px', height: '20px' } },
        { key: 'b', parentKey: 'root', tag: 'div', style: { display: 'block', width: '60px', height: '20px' } },
      ],
    });
    assert.equal(cleanFull.status, AUDIT_STATUS_OK);
    assert.ok(maxRectDiff(rectsByKey(r), rectsByKey(cleanFull)) <= 0.05, 'delta geometry matches Clean Full with U+FFFD tag semantics');

    const follow = session.updateDelta('upd-tag', { nodes: [{ key: 'b', style: { width: '77px', height: '20px' } }] });
    assert.equal(follow.status, AUDIT_STATUS_OK);
    assert.equal(follow.resyncRecovered, false);
    assert.equal(follow.boxCount, 3);

    const emojiFull = session.mountTree('emoji-only', {
      viewport,
      nodes: [{ key: 'e', tag: '😀', style: { display: 'block', width: '50px', height: '30px' } }],
    });
    assert.equal(emojiFull.status, AUDIT_STATUS_OK);
    assert.equal(emojiFull.boxCount, 1);
  } finally {
    session.disposeAll();
    clean.disposeAll();
  }
});

test('Full non-OK branch syncs record.live=false and needsFull=true without committing model, then next updateDelta Full-heals cleanly', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const treeKey = 'full-non-ok';
  try {
    assert.equal(session.mountTree(treeKey, {
      viewport: { width: 400, height: 300, dpr: 1 },
      nodes: [
        { key: 'r', tag: 'div', style: { display: 'block', width: '300px', height: '100px' } },
        { key: 'a', parentKey: 'r', tag: 'div', style: { display: 'block', width: '80px', height: '20px' } },
        { key: 'b', parentKey: 'r', tag: 'div', style: { display: 'block', width: '60px', height: '20px' } },
      ],
    }).status, AUDIT_STATUS_OK);
    assert.equal(session.sessionInfo(treeKey).live, true);

    const before = captureSessionState(session, treeKey);
    const realApi = session.exports;
    session.exports = {
      ...realApi,
      audit_step: (sid, kind, count, w, h) => {
        if (kind === 0) return 2; // Force Full PROTOCOL_ERROR once until restored
        return realApi.audit_step(sid, kind, count, w, h);
      },
    };

    // replaceChildren sets model.forceFull = true so updateDelta takes the direct Full branch (no delta attempt).
    const failed = session.updateDelta(treeKey, {
      ops: [{ op: 'replaceChildren', parentKey: 'r', childKeys: ['b'] }],
    });
    session.exports = realApi;

    assert.equal(failed.status, 2, 'status preserves real Rust non-OK status code');
    assert.equal(failed.needsFull, true, 'non-OK Full result honestly reports needsFull=true');
    assert.equal(failed.boxCount, 0);
    assert.equal(failed.kind, 'full');
    assert.equal(session.sessionInfo(treeKey).live, false, 'record.live synced to false on non-OK Full');
    const afterFailRec = session._trees.get(treeKey);
    assert.equal(afterFailRec.nodes, before.refs.nodesMap, 'uncommitted model nodes Map identity unchanged');
    assert.equal(afterFailRec.nodeIdByKey, before.refs.n2kMap);
    assert.equal(afterFailRec.keyByNodeId, before.refs.k2nMap);
    assertModelSnapshotEqual(modelSnapshot(afterFailRec), { ...before.model, live: false }, 'failed Full must not commit model state');
    assert.equal(session.sessionInfo(treeKey).internedStyleCount, before.styleInternCount, 'uncommitted styles rolled back on failed Full');

    // With record.live=false, next normal updateDelta immediately rebuilds via Full and restores boxes.
    const healed = session.updateDelta(treeKey, { nodes: [{ key: 'b', style: { width: '95px', height: '20px' } }] });
    assert.equal(healed.status, AUDIT_STATUS_OK);
    assert.equal(healed.kind, 'full');
    assert.equal(healed.needsFull, false);
    assert.equal(healed.resyncRecovered, false);
    assert.equal(healed.boxCount, 3, 'node a from failed replaceChildren removal must still exist after recovery');
    assert.deepEqual(Array.from(healed.boxesSoA.nodeKeys).sort(), ['a', 'b', 'r']);
    assert.equal(healed.boxesSoA.w[healed.boxesSoA.nodeKeys.indexOf('b')], 95);
    assert.equal(session.sessionInfo(treeKey).live, true);
    assertLiveBijection(afterFailRec);
  } finally {
    session.disposeAll();
  }
});
