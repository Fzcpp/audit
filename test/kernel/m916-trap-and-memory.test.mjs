import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_STATUS_OK,
  AUDIT_STATUS_PROTOCOL_ERROR,
  AUDIT_OUTPUT_STRIDE,
  createAuditKernelSession,
} from '../../kernel/session.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const WASM_PATH = path.resolve(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

function wasmBytes() {
  return readFileSync(WASM_PATH);
}

function flexDescriptor(rootW = '300px', childW = '50px') {
  return {
    viewport: { width: 400, height: 300, dpr: 1 },
    nodes: [
      { key: 'root', tag: 'div', style: { display: 'flex', width: rootW, height: '100px', columnGap: '10px' } },
      { key: 'a', parentKey: 'root', tag: 'div', style: { width: childW, height: '40px' } },
      { key: 'b', parentKey: 'root', tag: 'div', style: { width: '80px', height: '40px' } },
    ],
  };
}

function widthAt(res, key) {
  const i = res.boxesSoA.nodeKeys.indexOf(key);
  assert.ok(i >= 0, `key ${String(key)} present in boxes`);
  return res.boxesSoA.w[i];
}

test('M916 delta audit_step trap surfaces as WASM_TRAP, rolls back the patch, and next delta Full-heals', async (t) => {
  if (!existsSync(WASM_PATH)) { t.skip('dist wasm unavailable'); return; }
  const session = await createAuditKernelSession(wasmBytes());
  try {
    assert.equal(session.mountTree('t', flexDescriptor()).status, AUDIT_STATUS_OK);
    const sid = session.sessionInfo('t').sessionId;
    const realApi = session.exports;
    let trapped = false;
    session.exports = {
      ...realApi,
      audit_step: (s, kind, count, w, h) => {
        if (kind === 1 && !trapped) {
          trapped = true;
          throw new WebAssembly.RuntimeError('unreachable (simulated Rust panic/abort trap)');
        }
        return realApi.audit_step(s, kind, count, w, h);
      },
    };
    assert.throws(
      () => session.updateDelta('t', { nodes: [{ key: 'a', style: { width: '99px', height: '40px' } }] }),
      (err) => err && err.code === 'WASM_TRAP' && err.status === AUDIT_STATUS_PROTOCOL_ERROR
        && err.cause instanceof WebAssembly.RuntimeError,
      'delta trap must be converted to a coded AuditKernelSessionError, not a raw RuntimeError',
    );
    session.exports = realApi;
    assert.equal(session.sessionInfo('t').live, false, 'trapped delta must mark the tree not-live');
    assert.equal(session.sessionInfo('t').nodeCount, 3, 'committed model must survive the trap');

    // Next delta rebuilds via canonical Full (live=false) and the trapped
    // patch width 99 never appears.
    const healed = session.updateDelta('t', { nodes: [{ key: 'a', style: { width: '81px', height: '40px' } }] });
    assert.equal(healed.status, AUDIT_STATUS_OK);
    assert.equal(healed.kind, 'full');
    assert.equal(widthAt(healed, 'a'), 81);
    assert.equal(widthAt(healed, 'b'), 80);
    assert.equal(session.sessionInfo('t').live, true);
    assert.equal(session.exports.audit_session_exists(sid), 1, 'heal reuses the same wasm session id');
  } finally {
    session.disposeAll();
  }
});

test('M916 mountTree Full trap leaves no phantom tree and disposeAll still frees other trees', async (t) => {
  if (!existsSync(WASM_PATH)) { t.skip('dist wasm unavailable'); return; }
  const session = await createAuditKernelSession(wasmBytes());
  try {
    assert.equal(session.mountTree('good', flexDescriptor()).status, AUDIT_STATUS_OK);
    const goodSid = session.sessionInfo('good').sessionId;
    const realApi = session.exports;
    session.exports = {
      ...realApi,
      audit_step: (s, kind, count, w, h) => {
        if (kind === 0) throw new WebAssembly.RuntimeError('unreachable (simulated Full trap)');
        return realApi.audit_step(s, kind, count, w, h);
      },
    };
    assert.throws(
      () => session.mountTree('bad', flexDescriptor()),
      (err) => err && err.code === 'WASM_TRAP',
    );
    session.exports = realApi;
    assert.equal(session.hasTree('bad'), false, 'trapped first mount must not register a tree');
    assert.equal(session.sessionInfo('bad'), null);
    // The pre-existing tree is untouched and still delta-able.
    const upd = session.updateDelta('good', { nodes: [{ key: 'a', style: { width: '55px', height: '40px' } }] });
    assert.equal(upd.status, AUDIT_STATUS_OK);
    assert.equal(widthAt(upd, 'a'), 55);
    assert.equal(session.exports.audit_session_exists(goodSid), 1);
  } finally {
    session.disposeAll();
  }
  assert.equal(session.hasTree('good'), false);
});

test('M916 zero-width viewport mount is an honest non-OK Full (audit_session_new rejection is checked)', async (t) => {
  if (!existsSync(WASM_PATH)) { t.skip('dist wasm unavailable'); return; }
  const session = await createAuditKernelSession(wasmBytes());
  try {
    // normalizeViewport allows width 0, but the Rust audit_session_new
    // rejects non-positive viewports with 2 and does not register. Before
    // M916 the return was ignored and the following step decided the status
    // on a never-created session.
    const res = session.mountTree('zero', {
      viewport: { width: 0, height: 300, dpr: 1 },
      nodes: [{ key: 'root', tag: 'div', style: { display: 'block', width: '10px' } }],
    });
    assert.equal(res.status, AUDIT_STATUS_PROTOCOL_ERROR);
    assert.equal(res.needsFull, true);
    assert.equal(session.hasTree('zero'), false, 'rejected first mount leaves no tree record');
    assert.equal(session.sessionInfo('zero'), null);

    const ok = session.mountTree('zero', flexDescriptor());
    assert.equal(ok.status, AUDIT_STATUS_OK);
    assert.equal(session.sessionInfo('zero').live, true);
  } finally {
    session.disposeAll();
  }
});

test('M916 lying audit_output_stride / out-of-bounds output ptr are rejected as WASM_ABI', async (t) => {
  if (!existsSync(WASM_PATH)) { t.skip('dist wasm unavailable'); return; }
  const session = await createAuditKernelSession(wasmBytes());
  try {
    assert.equal(session.mountTree('t', flexDescriptor()).status, AUDIT_STATUS_OK);
    const realApi = session.exports;

    session.exports = { ...realApi, audit_output_stride: () => 7 };
    assert.throws(
      () => session.rawOutputView(),
      (err) => err && err.code === 'WASM_ABI',
      'stride != 12 must be rejected instead of decoding wrong columns',
    );

    session.exports = { ...realApi, audit_output_ptr: () => 0xfffff000 };
    assert.throws(
      () => session.rawOutputView(),
      (err) => err && err.code === 'WASM_ABI',
      'out-of-bounds output ptr must be a coded WASM_ABI error, not a raw RangeError',
    );

    session.exports = { ...realApi, audit_box_count: () => 0xffffffff };
    assert.throws(
      () => session.rawOutputView(),
      (err) => err && err.code === 'WASM_ABI',
      'absurd box count must be rejected before allocating a view',
    );
    session.exports = realApi;
    assert.equal(session.rawOutputView().length, 3 * AUDIT_OUTPUT_STRIDE, 'real exports still work after mocks');
  } finally {
    session.disposeAll();
  }
});

test('M916 memory.grow detaches stale views but fresh reads re-read memory.buffer and stay correct', async (t) => {
  if (!existsSync(WASM_PATH)) { t.skip('dist wasm unavailable'); return; }
  const session = await createAuditKernelSession(wasmBytes());
  try {
    const mounted = session.mountTree('t', flexDescriptor('300px', '50px'));
    assert.equal(mounted.status, AUDIT_STATUS_OK);
    const api = session.exports;
    const stale = session.rawOutputView();
    assert.equal(stale.length, 3 * AUDIT_OUTPUT_STRIDE);
    const before = Float32Array.from(stale);

    // Grow wasm memory directly: any view created before the grow detaches
    // (length reads 0). This is the hazard _writeBuffersToWasm/_makeResult
    // avoid by re-reading api.memory.buffer after ensure_capacity.
    const grewBy = api.memory.grow(64);
    assert.ok(grewBy >= 0, 'memory.grow must succeed on the dist wasm instance');
    assert.equal(stale.length, 0, 'pre-grow view must be detached (documents why views are never cached)');

    // A further delta after the manual grow must carry correct fresh values
    // (the re-read-buffer path in _writeBuffersToWasm/_makeResult).
    const many = session.updateDelta('t', {
      ops: [{ op: 'InsertNode', record: { key: 'wide', parentKey: 'root', order: 2, style: { width: '120px', height: '40px' }, tag: 'div' } }],
    });
    assert.equal(many.status, AUDIT_STATUS_OK);
    assert.equal(widthAt(many, 'wide'), 120);
    assert.equal(widthAt(many, 'a'), 50);
    const fresh = session.rawOutputView();
    assert.equal(fresh.length, many.boxCount * AUDIT_OUTPUT_STRIDE);
    assert.ok(fresh.length > 0);
    assert.ok(before.length === 3 * AUDIT_OUTPUT_STRIDE);
  } finally {
    session.disposeAll();
  }
});

test('M916 throwing audit_line_output_stride surfaces as coded WASM_TRAP; next delta Full-heals', async (t) => {
  if (!existsSync(WASM_PATH)) { t.skip('dist wasm unavailable'); return; }
  const session = await createAuditKernelSession(wasmBytes());
  try {
    assert.equal(session.mountTree('t', flexDescriptor()).status, AUDIT_STATUS_OK);
    const realApi = session.exports;
    let throwsLeft = 1;
    session.exports = {
      ...realApi,
      audit_line_output_stride: () => {
        if (throwsLeft > 0) {
          throwsLeft -= 1;
          throw new RangeError('audit_line_output_stride detached (simulated trap)');
        }
        return realApi.audit_line_output_stride();
      },
    };
    assert.throws(
      () => session.updateDelta('t', { nodes: [{ key: 'a', style: { width: '99px', height: '40px' } }] }),
      (err) => err && err.name === 'AuditKernelSessionError' && err.code === 'WASM_TRAP'
        && err.status === AUDIT_STATUS_PROTOCOL_ERROR && err.cause instanceof RangeError,
      'trapping line getter must be a coded WASM_TRAP, not a raw RangeError',
    );

    session.exports = realApi;
    // The line getter runs inside _makeResult; the WASM_TRAP flows through
    // updateDelta's catch, which forces live=false + intern rollback. The
    // next delta therefore rebuilds through a canonical Full (heal), and
    // the trapped-result patch width 99 never surfaces as live geometry.
    assert.equal(session.sessionInfo('t').live, false, 'trapped _makeResult must mark the tree not-live');
    const next = session.updateDelta('t', { nodes: [{ key: 'a', style: { width: '81px', height: '40px' } }] });
    assert.equal(next.status, AUDIT_STATUS_OK);
    assert.equal(next.kind, 'full');
    assert.equal(widthAt(next, 'a'), 81);
    assert.equal(widthAt(next, 'b'), 80);
    assert.equal(session.sessionInfo('t').live, true);

    // Heal parity: a WASM_TRAP-surfacing _makeResult must not wedge the
    // session — subsequent deltas under a persistent trapping stub keep
    // throwing coded errors, and the session recovers with real exports.
    session.exports = {
      ...realApi,
      audit_line_output_stride: () => { throw new RangeError('still trapped'); },
    };
    assert.throws(
      () => session.updateDelta('t', { nodes: [{ key: 'a', style: { width: '88px', height: '40px' } }] }),
      (err) => err && err.code === 'WASM_TRAP',
      'persistent line-getter trap must stay coded',
    );
    assert.equal(session.sessionInfo('t').live, false, 'persistent trap must keep the tree not-live');
    session.exports = realApi;
    const healed = session.updateDelta('t', { nodes: [{ key: 'a', style: { width: '77px', height: '40px' } }] });
    assert.equal(healed.status, AUDIT_STATUS_OK);
    assert.equal(widthAt(healed, 'a'), 77);
    assert.equal(session.sessionInfo('t').live, true);
  } finally {
    session.disposeAll();
  }
});

test('M916 trapping audit_session_free still removes the JS record (no leaked treeKey)', async (t) => {
  if (!existsSync(WASM_PATH)) { t.skip('dist wasm unavailable'); return; }
  const session = await createAuditKernelSession(wasmBytes());
  assert.equal(session.mountTree('t', flexDescriptor()).status, AUDIT_STATUS_OK);
  const realApi = session.exports;
  session.exports = {
    ...realApi,
    audit_session_free: () => { throw new WebAssembly.RuntimeError('unreachable (simulated free trap)'); },
  };
  assert.equal(session.dispose('t'), false, 'trapping free reports false');
  assert.equal(session.hasTree('t'), false, 'JS record must be removed even when free traps');
  assert.equal(session.sessionInfo('t'), null);
  assert.equal(session.stats.sessionFreeCount, 1);
  session.exports = realApi;
  // disposeAll must complete despite the trapped free above.
  session.disposeAll();
  assert.equal(session.hasTree('t'), false);
});
