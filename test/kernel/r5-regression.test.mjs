import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_STATUS_OK,
  AUDIT_STATUS_PROTOCOL_ERROR,
  AUDIT_STATUS_RESYNC,
  AuditKernelSessionError,
  createAuditKernelSession,
} from '../../kernel/session.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(TEST_DIR, '..', '..', 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

function wasmBytes() {
  return readFileSync(WASM_PATH);
}

function flexDescriptor() {
  return {
    viewport: { width: 400, height: 300, dpr: 1 },
    nodes: [
      { key: 'r', tag: 'div', style: { display: 'block', width: '300px', height: '100px' } },
      { key: 'a', parentKey: 'r', tag: 'div', style: { width: '80px', height: '20px' } },
      { key: 'b', parentKey: 'r', tag: 'div', style: { width: '60px', height: '20px' } },
    ],
  };
}

function widthAt(res, key) {
  const idx = res.boxesSoA.nodeKeys.indexOf(key);
  assert.ok(idx >= 0, `key ${String(key)} present in boxes`);
  return res.boxesSoA.w[idx];
}

test('M180: autoResync retry Full failure reports needsFull=true and marks tree not live', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    assert.equal(session.mountTree('t', flexDescriptor()).status, AUDIT_STATUS_OK);
    const realApi = session.exports;
    let deltaFailed = false;
    session.exports = {
      ...realApi,
      audit_step: (sid, kind, count, w, h) => {
        if (kind === 1 && !deltaFailed) { deltaFailed = true; return AUDIT_STATUS_RESYNC; }
        if (kind === 0 && deltaFailed) { deltaFailed = false; return AUDIT_STATUS_PROTOCOL_ERROR; }
        return realApi.audit_step(sid, kind, count, w, h);
      },
    };
    const failed = session.updateDelta('t', { nodes: [{ key: 'a', style: { width: '99px', height: '20px' } }] });
    session.exports = realApi;

    assert.equal(failed.status, AUDIT_STATUS_PROTOCOL_ERROR);
    assert.equal(failed.needsFull, true, 'failed retry Full must honestly report needsFull');
    assert.equal(failed.boxCount, 0);
    assert.equal(session.sessionInfo('t').live, false, 'failed retry Full must sync record.live=false');
    assert.equal(widthAt(session.mountTree('t', flexDescriptor()), 'a'), 80, 'remount baseline');

    // Next delta after a failed Full heal must take the Full path, not a bare Delta,
    // and the rolled-back patch (a=99) must never appear.
    const healed = session.updateDelta('t', { nodes: [{ key: 'a', style: { width: '81px', height: '20px' } }] });
    assert.equal(healed.status, AUDIT_STATUS_OK);
    assert.equal(widthAt(healed, 'a'), 81);
    assert.equal(session.sessionInfo('t').live, true);
  } finally {
    session.disposeAll();
  }
});

test('M180: failed retry Full keeps committed model; next updateDelta rebuilds via Full', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    session.mountTree('t', flexDescriptor());
    const realApi = session.exports;
    let stage = 0;
    session.exports = {
      ...realApi,
      audit_step: (sid, kind, count, w, h) => {
        if (kind === 1 && stage === 0) { stage = 1; return AUDIT_STATUS_PROTOCOL_ERROR; }
        if (kind === 0 && stage === 1) { stage = 2; return AUDIT_STATUS_PROTOCOL_ERROR; }
        return realApi.audit_step(sid, kind, count, w, h);
      },
    };
    const failed = session.updateDelta('t', { nodes: [{ key: 'a', style: { width: '99px', height: '20px' } }] });
    session.exports = realApi;
    assert.equal(failed.status, AUDIT_STATUS_PROTOCOL_ERROR);
    assert.equal(failed.needsFull, true);
    assert.equal(session.sessionInfo('t').live, false);

    const healed = session.updateDelta('t', { nodes: [{ key: 'b', style: { width: '61px', height: '20px' } }] });
    assert.equal(healed.status, AUDIT_STATUS_OK);
    assert.equal(healed.kind, 'full', 'next updateDelta after failed Full must rebuild via Full');
    assert.equal(widthAt(healed, 'a'), 80, 'failed patch width 99 must be rolled back');
    assert.equal(widthAt(healed, 'b'), 61);
    assert.equal(session.sessionInfo('t').live, true);
  } finally {
    session.disposeAll();
  }
});

test('M180: mountTree non-OK Full reports needsFull=true', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    const realApi = session.exports;
    session.exports = {
      ...realApi,
      audit_step: (sid, kind, count, w, h) => (kind === 0 ? AUDIT_STATUS_PROTOCOL_ERROR : realApi.audit_step(sid, kind, count, w, h)),
    };
    const failed = session.mountTree('t', flexDescriptor());
    session.exports = realApi;
    assert.equal(failed.status, AUDIT_STATUS_PROTOCOL_ERROR);
    assert.equal(failed.needsFull, true, 'non-OK mountTree Full must report needsFull');
    assert.equal(session.hasTree('t'), false, 'failed first mount leaves no tree record');
    assert.equal(session.sessionInfo('t'), null);

    const ok = session.mountTree('t', flexDescriptor());
    assert.equal(ok.status, AUDIT_STATUS_OK);
    assert.equal(ok.boxCount, 3);
    assert.equal(session.sessionInfo('t').live, true);
  } finally {
    session.disposeAll();
  }
});

test('M180: autoResync=false passes through the real wasm status (2 stays 2)', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    session.mountTree('t', flexDescriptor());
    const realApi = session.exports;
    session.exports = {
      ...realApi,
      audit_step: (sid, kind, count, w, h) => (kind === 1 ? AUDIT_STATUS_PROTOCOL_ERROR : realApi.audit_step(sid, kind, count, w, h)),
    };
    const failed = session.updateDelta('t', { nodes: [{ key: 'a', style: { width: '99px', height: '20px' } }] }, { autoResync: false });
    session.exports = realApi;
    assert.equal(failed.status, AUDIT_STATUS_PROTOCOL_ERROR, 'status 2 must not be rewritten to RESYNC(1)');
    assert.equal(failed.needsFull, true);
    assert.equal(session.sessionInfo('t').live, false);

    const healed = session.updateDelta('t', { nodes: [{ key: 'a', style: { width: '81px', height: '20px' } }] });
    assert.equal(healed.status, AUDIT_STATUS_OK);
    assert.equal(widthAt(healed, 'a'), 81);
  } finally {
    session.disposeAll();
  }
});

test('M180: self-heal attempts record the real first-attempt status', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    session.mountTree('t', flexDescriptor());
    const realApi = session.exports;

    let forced = AUDIT_STATUS_PROTOCOL_ERROR;
    session.exports = {
      ...realApi,
      audit_step: (sid, kind, count, w, h) => {
        if (kind === 1 && forced !== null) { const s = forced; forced = null; return s; }
        return realApi.audit_step(sid, kind, count, w, h);
      },
    };
    const healedFromProtocol = session.updateDelta('t', { nodes: [{ key: 'a', style: { width: '91px', height: '20px' } }] });
    assert.equal(healedFromProtocol.status, AUDIT_STATUS_OK);
    assert.equal(healedFromProtocol.resyncRecovered, true);
    assert.deepEqual(healedFromProtocol.attempts, [
      { kind: 'delta', status: AUDIT_STATUS_PROTOCOL_ERROR },
      { kind: 'full', status: AUDIT_STATUS_OK },
    ], 'PROTOCOL_ERROR heal must not be recorded as RESYNC');

    forced = AUDIT_STATUS_RESYNC;
    const healedFromResync = session.updateDelta('t', { nodes: [{ key: 'a', style: { width: '92px', height: '20px' } }] });
    session.exports = realApi;
    assert.equal(healedFromResync.status, AUDIT_STATUS_OK);
    assert.deepEqual(healedFromResync.attempts, [
      { kind: 'delta', status: AUDIT_STATUS_RESYNC },
      { kind: 'full', status: AUDIT_STATUS_OK },
    ]);
  } finally {
    session.disposeAll();
  }
});

test('M180: mount descriptor parent refs never fall back to kernelNodeId space', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    // External keys r/a/b get kernelNodeIds 1/2/3. parentKey 2 is a numeric external
    // key that does not exist; it must NOT silently attach c under kernelNodeId 2 ('a').
    const res = session.mountTree('t', {
      viewport: { width: 400, height: 300, dpr: 1 },
      nodes: [
        { key: 'r', tag: 'div', style: { display: 'block', width: '300px', height: '100px' } },
        { key: 'a', parentKey: 'r', tag: 'div', style: { width: '80px', height: '20px' } },
        { key: 'b', parentKey: 'r', tag: 'div', style: { width: '60px', height: '20px' } },
        { key: 'c', parentKey: 2, tag: 'div', style: { width: '10px', height: '10px' } },
      ],
    });
    assert.equal(res.status, AUDIT_STATUS_OK);
    const rec = session._trees.get('t');
    assert.equal(rec.nodes.get('c').parentKey, null, 'parentKey 2 has no external key 2 and must become a root, never kernelNodeId 2');
    assert.ok(res.boxesSoA.nodeKeys.includes('c'));
  } finally {
    session.disposeAll();
  }
});

test('M180: duplicate external keys in one mount descriptor throw instead of silently overwriting', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    assert.throws(
      () => session.mountTree('dup', {
        viewport: { width: 400, height: 300, dpr: 1 },
        nodes: [
          { key: 'r', tag: 'div', style: { display: 'block', width: '300px', height: '100px' } },
          { key: 'a', parentKey: 'r', tag: 'div', style: { width: '80px', height: '20px' } },
          { key: 'a', parentKey: 'r', tag: 'div', style: { width: '55px', height: '20px' } },
        ],
      }),
      TypeError,
    );
    assert.equal(session.hasTree('dup'), false, 'rejected descriptor must not leave a tree record');
  } finally {
    session.disposeAll();
  }
});

test('M180: wrapper refs honour explicit refSpace (externalKey wrapper never resolves as kernelNodeId)', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    session.mountTree('t', {
      viewport: { width: 400, height: 300, dpr: 1 },
      nodes: [
        { key: 100, tag: 'div', style: { display: 'block', width: '300px', height: '100px' } },
        { key: 3, parentKey: 100, tag: 'div', style: { width: '80px', height: '20px' } },
        { key: 'z', parentKey: 100, tag: 'div', style: { width: '60px', height: '20px' } },
      ],
    });
    const rec = session._trees.get('t');
    assert.equal(rec.nodeIdByKey.get('z'), 3, 'kernelNodeId 3 belongs to z; external key 3 is a different node');

    // Explicit externalKey space: { kernelNodeId: 3 } is the external key 3, not kernel id 3.
    const r1 = session.updateDelta('t', {
      ops: [{ op: 'SetStyle', refSpace: 'externalKey', kernelNodeId: 3, style: { width: '55px', height: '20px' } }],
    });
    assert.equal(r1.status, AUDIT_STATUS_OK);
    assert.equal(widthAt(r1, 3), 55, 'external key 3 width updated');
    assert.equal(widthAt(r1, 'z'), 60, 'kernelNodeId 3 owner z untouched in external space');

    // Explicit kernelNodeId wrapper: { kernelNodeId: 3 } hits z.
    const r2 = session.updateDelta('t', {
      ops: [{ op: 'SetStyle', refSpace: 'kernelNodeId', kernelNodeId: 3, style: { width: '66px', height: '20px' } }],
    });
    assert.equal(r2.status, AUDIT_STATUS_OK);
    assert.equal(widthAt(r2, 'z'), 66);
    assert.equal(widthAt(r2, 3), 55, 'external key 3 untouched in kernel space');

    // External-space wrapper remove of a missing external key is ignored idempotently.
    const beforeIgnored = session.stats.ignoredMissingRemoveCount;
    const r3 = session.updateDelta('t', {
      ops: [{ op: 'RemoveNode', refSpace: 'externalKey', kernelNodeId: 999 }],
    });
    assert.equal(r3.status, AUDIT_STATUS_OK);
    assert.equal(session.stats.ignoredMissingRemoveCount, beforeIgnored + 1);
    assert.ok(r3.boxesSoA.nodeKeys.includes('z'));
  } finally {
    session.disposeAll();
  }
});

test('M180: invalidate on an unknown node throws UNKNOWN_NODE_KEY; global invalidate still works', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    session.mountTree('t', flexDescriptor());
    const rec = session._trees.get('t');

    for (const [label, patch, options] of [
      ['external unknown', { ops: [{ op: 'invalidate', key: 'ghost' }] }, undefined],
      ['kernel-space unknown', { ops: [{ op: 'invalidate', nodeId: 999 }] }, { refSpace: 'kernelNodeId' }],
      ['wrapper unknown', { ops: [{ op: 'invalidate', kernelNodeId: 999 }] }, undefined],
    ]) {
      assert.throws(
        () => session.updateDelta('t', patch, options),
        (err) => err instanceof AuditKernelSessionError && err.code === 'UNKNOWN_NODE_KEY',
        `${label} invalidate must throw`,
      );
      assert.equal(session.sessionInfo('t').live, true, `${label}: failed invalidate must not kill the tree`);
      assert.equal(rec.nodes.size, 3);
    }

    // Global invalidate (no target ref) remains the documented force-Full escape hatch.
    const global1 = session.updateDelta('t', { ops: [{ op: 'invalidate' }] });
    assert.equal(global1.status, AUDIT_STATUS_OK);
    assert.equal(global1.boxCount, 3);

    // Known-node invalidate still works in both spaces.
    const kidA = rec.nodeIdByKey.get('a');
    const known = session.updateDelta('t', { ops: [{ op: 'invalidate', kernelNodeId: kidA }] });
    assert.equal(known.status, AUDIT_STATUS_OK);
    assert.equal(known.boxCount, 3);
  } finally {
    session.disposeAll();
  }
});

test('M180: mount descriptor build failure leaves no ghost tree and rolls back interns', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    const beforeStyles = session._stylesById.size;
    assert.throws(
      () => session.mountTree('ghost', {
        viewport: { width: 400, height: 300, dpr: 1 },
        nodes: [
          { key: 'a', parentKey: 'b', tag: 'div', style: { width: '111px', height: '11px' } },
          { key: 'b', parentKey: 'a', tag: 'div', style: { width: '222px', height: '22px' } },
        ],
      }),
      (err) => err instanceof AuditKernelSessionError && err.code === 'CYCLE',
    );
    assert.equal(session.hasTree('ghost'), false, 'failed first mount must not register a tree');
    assert.equal(session.sessionInfo('ghost'), null);
    assert.equal(session._stylesById.size, beforeStyles, 'styles interned during failed build must roll back');
    assert.throws(() => session.updateDelta('ghost', { nodes: [] }), /not mounted/);

    // A failed REMOUNT keeps the previously committed tree intact and live.
    assert.equal(session.mountTree('keep', flexDescriptor()).status, AUDIT_STATUS_OK);
    const keepStyles = session._stylesById.size;
    assert.throws(
      () => session.mountTree('keep', {
        viewport: { width: 400, height: 300, dpr: 1 },
        nodes: [
          { key: 'a', parentKey: 'b', tag: 'div', style: { width: '333px', height: '33px' } },
          { key: 'b', parentKey: 'a', tag: 'div', style: { width: '444px', height: '44px' } },
        ],
      }),
      (err) => err instanceof AuditKernelSessionError && err.code === 'CYCLE',
    );
    assert.equal(session.sessionInfo('keep').live, true, 'failed remount must not kill the committed tree');
    assert.equal(session.sessionInfo('keep').nodeCount, 3);
    assert.equal(session._stylesById.size, keepStyles, 'remount failure must roll back new interns');
    const after = session.updateDelta('keep', { nodes: [{ key: 'a', style: { width: '82px', height: '20px' } }] });
    assert.equal(after.status, AUDIT_STATUS_OK);
    assert.equal(after.kind, 'delta');
    assert.equal(widthAt(after, 'a'), 82);
  } finally {
    session.disposeAll();
  }
});

test('M180: output accessors refuse after disposeAll', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  session.mountTree('t', flexDescriptor());
  session.disposeAll();
  assert.throws(() => session.rawOutputView(), (err) => err instanceof AuditKernelSessionError && err.code === 'DISPOSED');
  assert.throws(() => session.soa, (err) => err instanceof AuditKernelSessionError && err.code === 'DISPOSED');
  assert.equal(session.hasTree('t'), false);
  assert.equal(session.sessionInfo('t'), null);
});
