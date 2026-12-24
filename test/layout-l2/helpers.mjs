import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');

function isFile(target) {
  try { return statSync(target).isFile(); } catch { return false; }
}

function mainRepoRoot() {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: AUDIT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (common) return path.resolve(path.dirname(common));
  } catch {}
  return path.dirname(AUDIT_DIR);
}

export function findTyporaRoot() {
  const candidates = [];
  if (process.env.AUDIT_TYPORA_ROOT) candidates.push(path.resolve(process.env.AUDIT_TYPORA_ROOT));
  candidates.push(path.resolve(AUDIT_DIR, '..', 'typora-wt-audit'));
  candidates.push(path.resolve(AUDIT_DIR, '..', '..', 'typora-wt-audit'));
  candidates.push(path.resolve(mainRepoRoot(), 'typora-wt-audit'));
  candidates.push('D:/Projects2027/lowpoly-game/typora-wt-audit');
  for (const dir of candidates) {
    const wasm = path.join(dir, 'layout-kernel', 'dist', 'layout_kernel.wasm');
    if (isFile(path.join(dir, 'package.json')) && isFile(wasm)) return { root: dir, wasmPath: wasm, wasmBytes: readFileSync(wasm) };
  }
  return null;
}

export function requireWasm(t) {
  const info = findTyporaRoot();
  if (!info) {
    t.skip('layout_kernel.wasm not found: set AUDIT_TYPORA_ROOT to a typora checkout with layout-kernel/dist/layout_kernel.wasm');
    return null;
  }
  return info;
}

export const EMPTY_TEXT = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };

export function makeFixedTextBundle(text, advance = 10, lineHeight = 20, metricsRev = 1) {
  const chars = Array.from(text);
  const advances = chars.map(() => advance);
  const width = advance * chars.length;
  const ascent = lineHeight - 5;
  const descent = 5;
  return {
    text,
    inline: [{
      kind: 'text', width, ascent, descent, strutAscent: ascent,
      lineAscent: ascent, lineBoxHeight: lineHeight, text, textOffset: 0, advances,
      normalLineHeight: lineHeight, naturalLineHeight: lineHeight, trimWidth: width, advanceOnly: false,
    }],
    textMetrics: { width, ascent, descent, normalLineHeight: lineHeight, xHeight: 7, strutAscent: ascent, lineAscent: ascent, lineBoxHeight: lineHeight },
    fontMetrics: { ascent, descent, strutAscent: ascent, normalLineHeight: lineHeight, lineAscent: ascent, lineBoxHeight: lineHeight, primaryNormalLineHeight: lineHeight, primaryLineAscent: ascent },
    metricsRev,
  };
}

export function makeCardTemplate() {
  return {
    templateId: 'test.card',
    nodes: [{
      tag: 'div',
      style: { display: 'flex', flexDirection: 'row', width: '360px', height: '100px', columnGap: '8px', paddingLeft: '10px', paddingTop: '6px' },
      children: [
        { tag: 'div', style: { display: 'block', width: '80px', height: '40px' } },
        { tag: 'div', style: { display: 'block', width: '60px', height: '40px' }, children: [{ tag: 'span', style: { display: 'block', width: '30px', height: '20px' } }] },
        { tag: 'p', style: { display: 'block', fontSize: '16px', lineHeight: '20px' }, text: 'HUD' },
      ],
    }],
    slots: [
      { name: 'leftWidth', type: 'style', targetLocalIndex: 1, prop: 'width' },
      { name: 'gap', type: 'style', targetLocalIndex: 0, prop: 'columnGap' },
      { name: 'label', type: 'text', targetLocalIndex: 4 },
    ],
  };
}

export function createMockLk2Session(options = {}) {
  const poolSize = options.poolSize || 4;
  const poolKeys = options.poolKeys || Array.from({ length: poolSize }, (_, i) => `ir:l2:${i}`);
  const capacity = 1024;
  const soa = {
    capacity,
    boxIds: new Uint32Array(capacity),
    boxFlags: new Uint8Array(capacity),
    boxRect: new Float32Array(capacity * 4),
    boxDirtyStamp: new Uint32Array(capacity),
    frameStamp: 0,
    fullSnapshot: false,
    boxCount: 0,
    removedCount: 0,
    removedIds: new Uint32Array(capacity),
    status: 0,
    flags: 0,
  };
  const slots = new Map(poolKeys.map((key, index) => [key, { key, index, inUse: false, highWater: 0, wasmState: 'none', tree: null, freshOwner: true }]));
  const state = {
    poolKeys,
    soa,
    fullCalls: [],
    deltaCalls: [],
    kernelSteps: 0,
    nextDeltaStatus: null,
    nextDeltaNeedsFull: false,
    throwNextDelta: null,
    throwOnFull: null,
    nextFullStatus: 0,
    conflictKeys: new Set(options.conflictKeys || []),
  };

  function activeBoxesForSlot(slot) {
    return slot.tree ? Array.from(slot.tree.nodes.values()) : [];
  }

  function writeBoxesSoa(targetSoa, entries, fullSnapshot, removed = []) {
    targetSoa.frameStamp += 1;
    targetSoa.fullSnapshot = fullSnapshot;
    targetSoa.flags = fullSnapshot ? 1 : 0;
    targetSoa.boxCount = entries.length;
    targetSoa.removedCount = removed.length;
    removed.forEach((id, i) => { targetSoa.removedIds[i] = id; });
    entries.forEach((e, ordinal) => {
      let slot = ordinal;
      if (targetSoa.idToSlot) {
        const mapped = targetSoa.idToSlot[e.id];
        if (mapped) slot = mapped - 1;
      }
      targetSoa.boxIds[slot] = e.id;
      targetSoa.boxFlags[slot] = fullSnapshot ? 3 : 1;
      targetSoa.boxRect[slot * 4] = e.rect[0];
      targetSoa.boxRect[slot * 4 + 1] = e.rect[1];
      targetSoa.boxRect[slot * 4 + 2] = e.rect[2];
      targetSoa.boxRect[slot * 4 + 3] = e.rect[3];
      targetSoa.boxDirtyStamp[slot] = targetSoa.frameStamp;
    });
  }

  // Simple deterministic layout model for mock tests: root width/height from styles; children placed horizontally with gap.
  function computeRects(tree, viewport) {
    const out = [];
    const stylesById = tree.styles;
    const rootIds = tree.roots.slice().sort((a, b) => (tree.nodes.get(a).order - tree.nodes.get(b).order) || (a - b));
    let cursorX = 0;
    for (const rid of rootIds) {
      const rnode = tree.nodes.get(rid);
      const rs = stylesById.get(rnode.styleId) || {};
      const rw = parseFloat(rs.width) || viewport.width;
      const rh = parseFloat(rs.height) || 50;
      out.push({ id: rid, rect: [cursorX, 0, rw, rh] });
      const kids = Array.from(tree.nodes.values()).filter((n) => n.parentId === rid).sort((a, b) => (a.order - b.order) || (a.id - b.id));
      const gap = parseFloat(rs.columnGap || rs.gap || '0') || 0;
      let kx = cursorX;
      for (const kid of kids) {
        const ks = stylesById.get(kid.styleId) || {};
        const kw = parseFloat(ks.width) || 50;
        const kh = parseFloat(ks.height) || 20;
        out.push({ id: kid.id, rect: [kx, 0, kw, kh] });
        kx += kw + gap;
      }
      cursorX += rw + 20;
    }
    out.sort((a, b) => a.id - b.id);
    return out;
  }

  const session = {
    poolKeys: Object.freeze(poolKeys.slice()),
    _slots: slots,
    get activeTreeKey() {
      for (const [k, s] of slots) if (s.inUse && s.selected) return k;
      for (const [, s] of slots) if (s.inUse) return s.key;
      return null;
    },
    get soa() { return soa; },
    get kernelStepCount() { return state.kernelSteps; },
    acquireTreeKey(preferred) {
      let slot = preferred !== undefined ? slots.get(preferred) : Array.from(slots.values()).find((s) => !s.inUse);
      if (!slot) { const e = new Error('POOL_EXHAUSTED'); e.code = 'POOL_EXHAUSTED'; throw e; }
      if (slot.inUse) { const e = new Error(`TREE_KEY_IN_USE ${slot.key}`); e.code = 'TREE_KEY_IN_USE'; throw e; }
      slot.inUse = true;
      slot.freshOwner = true;
      slot.tree = null;
      slot.highWater = 0;
      slot.wasmState = 'none';
      for (const s of slots.values()) s.selected = false;
      slot.selected = true;
      return slot.key;
    },
    selectTreeKey(key) {
      const slot = slots.get(key);
      if (!slot || !slot.inUse) { const e = new Error('TREE_KEY_NOT_OWNED'); e.code = 'TREE_KEY_NOT_OWNED'; throw e; }
      for (const s of slots.values()) s.selected = false;
      slot.selected = true;
      return key;
    },
    releaseTreeKey(key) {
      const slot = slots.get(key);
      if (!slot || !slot.inUse) { const e = new Error('TREE_KEY_NOT_OWNED'); e.code = 'TREE_KEY_NOT_OWNED'; throw e; }
      slot.inUse = false;
      slot.selected = false;
      slot.tree = null;
      slot.freshOwner = true;
      return key;
    },
    sendReset(arg1) {
      const key = typeof arg1 === 'string' ? arg1 : arg1?.treeKey;
      const slot = slots.get(key);
      if (slot) { slot.tree = null; slot.highWater = 0; slot.wasmState = 'reset'; }
      return { status: 0 };
    },
    sendFull(payload) {
      const key = payload.treeKey || session.activeTreeKey;
      state.fullCalls.push({ treeKey: key, payload });
      if (state.throwOnFull) {
        const err = typeof state.throwOnFull === 'function' ? state.throwOnFull(state.fullCalls.length, key) : state.throwOnFull;
        if (err) throw err;
      }
      if (state.conflictKeys.has(key) && (payload.nodes || []).some((n) => n.id <= 1)) {
        state.kernelSteps += 1;
        const err = new Error(`highWater conflict on ${key}`);
        err.code = 'NODE_ID_HIGH_WATER';
        throw err;
      }
      if (state.nextFullStatus !== 0) {
        state.kernelSteps += 1;
        const err = new Error(`full status ${state.nextFullStatus}`);
        err.code = state.nextFullStatus === 2 ? 'PROTOCOL_ERROR' : 'RESYNC';
        err.status = state.nextFullStatus;
        state.nextFullStatus = 0;
        throw err;
      }
      const slot = slots.get(key);
      const prev = slot?.tree;
      const styles = new Map((payload.styles || []).map((s) => [s.id, s.style]));
      const texts = new Map((payload.texts || []).map((t) => [t.id, t.bundle]));
      const nodes = new Map((payload.nodes || []).map((n) => [n.id, { ...n }]));
      const roots = (payload.roots || payload.nodes.filter((n) => n.parentId == null).map((n) => n.id)).slice();
      let hw = prev ? prev.highWater : 0;
      for (const id of nodes.keys()) hw = Math.max(hw, id);
      // Simulate real Lk2Session pre-Full Reset on freshOwner reused slot:
      if (slot && slot.freshOwner && slot.wasmState === 'live') {
        hw = 0;
        for (const id of nodes.keys()) hw = Math.max(hw, id);
      } else if (prev) {
        for (const id of nodes.keys()) {
          if (!prev.nodes.has(id) && id <= prev.highWater) {
            const err = new Error(`NodeId ${id} must be > highWater ${prev.highWater}`);
            err.code = 'NODE_ID_HIGH_WATER';
            throw err;
          }
        }
      }
      state.kernelSteps += 1;
      if (slot) {
        slot.tree = { roots, styles, texts, nodes, highWater: hw };
        slot.highWater = hw;
        slot.wasmState = 'live';
        slot.freshOwner = false;
      }
      const entries = computeRects({ roots, styles, texts, nodes }, payload.viewport || { width: 800, height: 600 });
      const target = payload.soa || soa;
      writeBoxesSoa(target, entries, true);
      return { status: 0, frameId: state.kernelSteps, flags: 1, fullSnapshot: true, frameStamp: target.frameStamp, boxCount: entries.length, removedCount: 0, lineCount: 0, stats: {}, treeKey: key, kind: 'full', healed: false, attempts: [{ kind: 'full', status: 0 }] };
    },
    sendDelta(payload) {
      const key = payload.treeKey || session.activeTreeKey;
      state.deltaCalls.push({ treeKey: key, payload, ops: payload.ops });
      if (state.throwNextDelta) {
        const err = state.throwNextDelta;
        state.throwNextDelta = null;
        if (err.code === 'PROTOCOL_ERROR') {
          const slot = slots.get(key);
          if (slot) slot.wasmState = 'awaiting_full';
        }
        throw err;
      }
      const slot = slots.get(key);
      if (slot && slot.wasmState === 'awaiting_full') {
        const err = new Error('awaiting_full'); err.code = 'AWAITING_FULL'; throw err;
      }
      state.kernelSteps += 1;
      const status = state.nextDeltaStatus !== null ? state.nextDeltaStatus : 0;
      state.nextDeltaStatus = null;
      if (status === 1) {
        if (!slot || !slot.tree) {
          const e = new Error('resync'); e.code = 'RESYNC'; e.status = 1; throw e;
        }
        // Heal inline
        const target = payload.soa || soa;
        const entries = computeRects(slot.tree, payload.viewport || { width: 800, height: 600 });
        writeBoxesSoa(target, entries, true);
        return { status: 0, healed: true, fullSnapshot: true, flags: 1, boxCount: entries.length, attempts: [{ kind: 'delta', status: 1 }, { kind: 'full', status: 0, heal: true }] };
      }
      if (status === 2 || status !== 0) {
        if (slot) slot.wasmState = 'awaiting_full';
        const err = new Error(`protocol_error status=${status}`);
        err.code = 'PROTOCOL_ERROR'; err.status = status;
        throw err;
      }
      if (state.nextDeltaNeedsFull) {
        state.nextDeltaNeedsFull = false;
        return { status: 0, needsFull: true, boxCount: 0 };
      }
      if (!slot || !slot.tree) {
        // Fresh delta on empty key -> self-heal or fail
        const tree = { roots: [], styles: new Map(), texts: new Map(), nodes: new Map(), highWater: 0 };
        applyOpsToMockTree(tree, payload.ops || []);
        const entries = computeRects(tree, payload.viewport || { width: 800, height: 600 });
        const target = payload.soa || soa;
        writeBoxesSoa(target, entries, false);
        return { status: 0, fullSnapshot: false, boxCount: entries.length, attempts: [{ kind: 'delta', status: 0 }] };
      }
      applyOpsToMockTree(slot.tree, payload.ops || []);
      const entries = computeRects(slot.tree, payload.viewport || { width: 800, height: 600 });
      // Sparse output: only nodes touched by ops
      const touchedIds = new Set();
      for (const op of payload.ops || []) {
        const code = typeof op.op === 'number' ? op.op : 0;
        if (op.nodeId !== undefined && op.nodeId !== null) touchedIds.add(op.nodeId);
        if (op.record && op.record.id) touchedIds.add(op.record.id);
      }
      let out = entries.filter((e) => touchedIds.has(e.id));
      if (out.length === 0 && entries.length > 0) out = entries.slice(0, 1);
      const target = payload.soa || soa;
      writeBoxesSoa(target, out, false);
      void activeBoxesForSlot;
      return { status: 0, fullSnapshot: false, boxCount: out.length, attempts: [{ kind: 'delta', status: 0 }] };
    },
  };

  return { session, state, soa, slots };
}

function applyOpsToMockTree(tree, ops) {
  for (const op of ops) {
    const code = typeof op.op === 'number' ? op.op : ({
      SetViewport: 1, InsertNode: 2, RemoveSubtree: 3, MoveNode: 4, SetStyle: 5, SetText: 6, SetChildrenOrder: 7, Invalidate: 8, UpsertStyle: 9, UpsertText: 10, Reset: 11,
    })[op.op];
    if (code === 9) {
      if (tree.styles.has(op.styleId) && JSON.stringify(tree.styles.get(op.styleId)) !== JSON.stringify(op.style)) {
        const e = new Error('UpsertStyle immutable'); e.code = 'UPSERT_IMMUTABLE'; throw e;
      }
      tree.styles.set(op.styleId, op.style);
    } else if (code === 10) {
      if (tree.texts.has(op.textId) && JSON.stringify(tree.texts.get(op.textId)) !== JSON.stringify(op.bundle)) {
        const e = new Error('UpsertText immutable'); e.code = 'UPSERT_IMMUTABLE'; throw e;
      }
      tree.texts.set(op.textId, op.bundle);
    } else if (code === 5) {
      const n = tree.nodes.get(op.nodeId);
      if (!n || !tree.styles.has(op.styleId)) { const e = new Error('STATE_INVALID SetStyle'); e.code = 'STATE_INVALID'; throw e; }
      n.styleId = op.styleId;
    } else if (code === 6) {
      const n = tree.nodes.get(op.nodeId);
      if (!n || !tree.texts.has(op.textRef)) { const e = new Error('STATE_INVALID SetText'); e.code = 'STATE_INVALID'; throw e; }
      n.textRef = op.textRef;
    } else if (code === 2) {
      const rec = op.record;
      if (rec.id <= tree.highWater || tree.nodes.has(rec.id)) { const e = new Error('NODE_ID_HIGH_WATER'); e.code = 'NODE_ID_HIGH_WATER'; throw e; }
      tree.nodes.set(rec.id, { ...rec });
      tree.highWater = rec.id;
      if (rec.parentId == null) tree.roots.push(rec.id);
    } else if (code === 3) {
      tree.nodes.delete(op.nodeId);
      tree.roots = tree.roots.filter((id) => id !== op.nodeId);
    } else if (code === 11) {
      tree.roots = []; tree.styles.clear(); tree.texts.clear(); tree.nodes.clear(); tree.highWater = 0;
    }
  }
}

export { existsSync, readFileSync };
