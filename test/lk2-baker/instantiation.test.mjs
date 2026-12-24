import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { readVarint5 } from '../../src/ir/bytes.mjs';
import { Lk2Session } from '../../src/lk2/session.mjs';
import { ROOT_SENTINEL, validateLk2Header } from '../../src/ir/lk2-patch.mjs';
import { openTemplateDescriptors, openTemplatePackage } from '../../src/ir-loader/index.mjs';
import {
  DEFAULT_AUDIT_ROOT,
  extractM0aTemplateSkeletons,
  loadM0aReportLf,
  resolveGamesRootForBaker,
} from '../../tools/lk2-baker/bake-lk2-node.mjs';
import { decodeLk2Sections } from '../../tools/lk2-baker/lk2-sections.mjs';
import {
  instantiateLk2TemplateForSession,
  mountPrebakedTemplateOnLk2Session,
  parseSelfContainedDeltaTemplateLayout,
  verifyLk2SessionPoolInstantiation,
} from '../../tools/lk2-baker/lk2-instantiate.mjs';
import { DEFAULT_TEMPLATE_TREE_KEY_PLACEHOLDER } from '../../tools/lk2-baker/lk2-template-plan.mjs';

function requireWasm(t) {
  const candidates = [];
  if (process.env.AUDIT_TYPORA_ROOT) candidates.push(process.env.AUDIT_TYPORA_ROOT);
  candidates.push(path.resolve(DEFAULT_AUDIT_ROOT, '..', 'typora-wt-audit'));
  try {
    const commonDir = path.dirname(path.resolve(DEFAULT_AUDIT_ROOT));
    candidates.push(path.join(commonDir, 'typora-wt-audit'));
  } catch {}
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(DEFAULT_AUDIT_ROOT), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (commonDir) candidates.push(path.join(path.resolve(path.dirname(commonDir)), 'typora-wt-audit'));
  } catch {}
  for (const root of candidates) {
    const wasmPath = path.join(root, 'layout-kernel', 'dist', 'layout_kernel.wasm');
    if (statSync(wasmPath, { throwIfNoEntry: false })) {
      return { root, wasmPath, wasmBytes: readFileSync(wasmPath) };
    }
  }
  t.skip('layout_kernel.wasm not found via AUDIT_TYPORA_ROOT or ../typora-wt-audit');
  return null;
}

function createRealSession(wasmBytes, options = {}) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
  return new Lk2Session(instance.exports, { capacity: 65536, poolSize: 8, ...options });
}

test('P2-1 prebaked templates use fixed 7-byte placeholder tree_key matching default Lk2Session pool keys', () => {
  const allBytes = readFileSync(path.join(DEFAULT_AUDIT_ROOT, 'reports', 'lk2-prebake', 'bin', 'all-games-lk2.air1'));
  const rb = decodeLk2Sections(allBytes);
  assert.equal(rb.frames.length, 45);
  assert.equal(DEFAULT_TEMPLATE_TREE_KEY_PLACEHOLDER, 'ir:l2:_');
  assert.equal(DEFAULT_TEMPLATE_TREE_KEY_PLACEHOLDER.length, 'ir:l2:0'.length);

  for (let i = 0; i < rb.frames.length; i += 1) {
    const h = validateLk2Header(rb.frames[i].bytes);
    assert.equal(h.treeKey, DEFAULT_TEMPLATE_TREE_KEY_PLACEHOLDER);
    assert.equal(h.treeKey.length, 7);
  }
});

test('P2-1a equal-length tree_key in-place patch keeps byte length and varint length prefix unchanged', (t) => {
  const wasm = requireWasm(t);
  if (!wasm) return;
  const allBytes = readFileSync(path.join(DEFAULT_AUDIT_ROOT, 'reports', 'lk2-prebake', 'bin', 'all-games-lk2.air1'));
  const rb = decodeLk2Sections(allBytes);

  for (const poolKey of ['ir:l2:0', 'ir:l2:3', 'ir:l2:7']) {
    const frame = rb.frames[4];
    const origPrefixByte = frame.bytes[24];
    assert.equal(origPrefixByte, 7);

    const patched = instantiateLk2TemplateForSession(rb, 4, {
      poolTreeKey: poolKey,
      nodeIdBase: 4000,
      styleIdBase: 500,
      textIdBase: 600,
      frameId: 777,
      viewport: { width: 390, height: 844, dpr: 1 },
    });
    assert.equal(patched.byteLength, frame.bytes.byteLength, 'total frame byte length unchanged');
    assert.equal(patched[24], origPrefixByte, 'varint length prefix byte unchanged');
    assert.deepEqual(patched.subarray(25, 25 + origPrefixByte), Uint8Array.from(Buffer.from(poolKey, 'utf8')));
    assert.equal(validateLk2Header(patched).treeKey, poolKey);

    // Non-equal length pool key must be rejected explicitly (zero memmove safety).
    assert.throws(() => instantiateLk2TemplateForSession(rb, 4, { poolTreeKey: 't:0', nodeIdBase: 10 }), /byte length/);

    // Kernel execution check on fresh Lk2Session owning poolTreeKey.
    const sess = createRealSession(wasm.wasmBytes);
    try { sess.selectTreeKey(poolKey); } catch { sess.acquireTreeKey(poolKey); }
    const base = sess.sendFull({ treeKey: poolKey, viewport: { width: 390, height: 844, dpr: 1 }, roots: [], styles: [], texts: [], nodes: [] });
    assert.equal(base.status, 0);
    const raw = sess.rawStep(patched);
    assert.equal(raw.result.status, 0, `kernel accepts patched frame for ${poolKey}`);
  }
});

test('P2-1b same stateful Lk2Session on fixed pool key mounts 2 templates without Upsert collision, keeps highWater in sync', (t) => {
  const wasm = requireWasm(t);
  if (!wasm) return;
  const allBytes = readFileSync(path.join(DEFAULT_AUDIT_ROOT, 'reports', 'lk2-prebake', 'bin', 'all-games-lk2.air1'));
  const rb = decodeLk2Sections(allBytes);

  for (const poolKey of ['ir:l2:0', 'ir:l2:3']) {
    const sess = createRealSession(wasm.wasmBytes);
    const v = verifyLk2SessionPoolInstantiation(sess, rb, 0, 1, 2, { poolTreeKey: poolKey });
    assert.equal(v.pass, true, JSON.stringify(v).slice(0, 600));
    assert.equal(v.baselineFullStatus, 0);
    assert.equal(v.mount1.status, 0);
    assert.equal(v.mount2.status, 0);
    assert.equal(v.mountUnderExternalParent.status, 0);
    assert.equal(v.mountUnderExternalParent.parentLinksCorrect, true);
    assert.equal(v.followUpSendDelta.status, 0, 'follow-up session.sendDelta works after mounts (highWater synced)');
    assert.equal(v.baselineNodeBoxesPreserved, true, 'pre-existing baseline node boxes are untouched');
    assert.ok(v.mount1.styleIdBase > 1, 'template styles do not collide with baseline style_id=1');
    assert.ok(v.mount2.styleIdBase >= v.mount1.styleIdBase + v.mount1.styleCount, 'second mount gets non-overlapping styleId space');
  }

  // Also verify a genuinely pre-populated user Lk2Session with style_id=1 of different content:
  // mounting via mountPrebakedTemplateOnLk2Session must NOT cause UpsertStyle(1) protocol_error / awaiting_full.
  const sess = createRealSession(wasm.wasmBytes);
  sess.sendFull({
    treeKey: 'ir:l2:0',
    viewport: { width: 390, height: 844, dpr: 1 },
    roots: [1],
    styles: [{ id: 1, style: { display: 'block', width: '333px', height: '77px' } }],
    texts: [{ id: 1, bundle: { text: '' } }],
    nodes: [{ id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
  });
  const m = mountPrebakedTemplateOnLk2Session(sess, rb, 0, { poolTreeKey: 'ir:l2:0' });
  assert.equal(m.status, 0);
  assert.ok(m.meta.styleIdBase > 1, 'styleIdBase avoids baseline style_id=1');
  const slotState = sess._slots.get('ir:l2:0');
  assert.equal(slotState.wasmState, 'live', 'session stays live (never awaiting_full from protocol_error)');
  assert.equal(sess._slots.get('ir:l2:0').tree.nodes.get(1).styleId, 1, 'original node 1 still references style_id 1');

  // And byte-level instantiation + rawStep on an established session with non-conflicting IDs also works.
  const rawBytes = instantiateLk2TemplateForSession(rb, 2, {
    poolTreeKey: 'ir:l2:0',
    nodeIdBase: 2000,
    styleIdBase: 5000,
    textIdBase: 6000,
    frameId: 888,
  });
  const rawRes = sess.rawStep(rawBytes);
  assert.equal(rawRes.result.status, 0, 'non-conflicting IDs do not collide with session style_id 1');
});

test('P2-1c targetParentNodeId attaches template roots under host container (both Lk2Session and byte-level paths)', (t) => {
  const wasm = requireWasm(t);
  if (!wasm) return;
  const allBytes = readFileSync(path.join(DEFAULT_AUDIT_ROOT, 'reports', 'lk2-prebake', 'bin', 'all-games-lk2.air1'));
  const rb = decodeLk2Sections(allBytes);

  const sess = createRealSession(wasm.wasmBytes);
  sess.sendFull({
    treeKey: 'ir:l2:0',
    viewport: { width: 390, height: 844, dpr: 1 },
    roots: [1],
    styles: [{ id: 1, style: { display: 'flex', flexDirection: 'column', width: '300px' } }],
    texts: [{ id: 1, bundle: { text: '' } }],
    nodes: [{ id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
  });

  // Template 0 has 1 root; template with multi-root is also tested via synthetic frame if needed.
  const mounted = mountPrebakedTemplateOnLk2Session(sess, rb, 0, { poolTreeKey: 'ir:l2:0', targetParentNodeId: 1 });
  assert.equal(mounted.status, 0);
  assert.equal(mounted.meta.hasExternalParent, true);
  const st = sess._slots.get('ir:l2:0').tree;
  const newRootId = mounted.meta.mappedNodeIds[0];
  assert.equal(st.nodes.get(newRootId).parentId, 1, 'new template root is child of host container 1, not a top-level root');
  assert.ok(!st.roots.includes(newRootId), 'new template root not added to session roots when targetParentNodeId specified');

  // Default without targetParentNodeId -> top-level root.
  const mRoot = mountPrebakedTemplateOnLk2Session(sess, rb, 1, { poolTreeKey: 'ir:l2:0' });
  assert.equal(mRoot.status, 0);
  const st2 = sess._slots.get('ir:l2:0').tree;
  assert.equal(st2.nodes.get(mRoot.meta.mappedNodeIds[0]).parentId, null);
  assert.ok(st2.roots.includes(mRoot.meta.mappedNodeIds[0]), 'default mode adds root to top-level roots');

  // Byte-level path root parent_id check via rawStep.
  const byteInst = instantiateLk2TemplateForSession(rb, 2, {
    poolTreeKey: 'ir:l2:0',
    nodeIdBase: 3000,
    styleIdBase: 7000,
    textIdBase: 8000,
    targetParentNodeId: 1,
    frameId: 777,
  });
  const dec = new Uint8Array(byteInst);
  // Parse via layout to confirm root parent slot varint5 == 1.
  const layout = parseSelfContainedDeltaTemplateLayout(dec);
  for (const off of layout.rootParentSlotOffsets) {
    assert.equal(readVarint5(dec, off), 1);
  }
  const raw = sess.rawStep(byteInst);
  assert.equal(raw.result.status, 0);
  const firstNodeParentSlotOffset = parseSelfContainedDeltaTemplateLayout(rb.frames[2].bytes).slots[0].parentIdOffset;
  assert.equal(readVarint5(byteInst, firstNodeParentSlotOffset), 1, 'patched root parent_id is external host NodeId 1');
  assert.equal(readVarint5(byteInst, layout.slots[0].nodeIdOffset), 3000, 'patched root node_id is nodeIdBase 3000');

  // Without targetParentNodeId, root parent_id is ROOT_SENTINEL.
  const byteTop = instantiateLk2TemplateForSession(rb, 2, {
    poolTreeKey: 'ir:l2:0',
    nodeIdBase: 4000,
    styleIdBase: 9000,
    textIdBase: 10000,
  });
  const layoutTop = parseSelfContainedDeltaTemplateLayout(byteTop);
  for (const off of layoutTop.rootParentSlotOffsets) {
    assert.equal(readVarint5(byteTop, off), ROOT_SENTINEL);
  }
});

test('P2-2 regenerated .air1 SEC_SLOTS count matches M0a slotDetails per template and nodeFlags bit0 is 0', (t) => {
  const gamesRoot = resolveGamesRootForBaker({ auditRoot: DEFAULT_AUDIT_ROOT });
  let extracted = null;
  if (gamesRoot) {
    const { report } = loadM0aReportLf(path.join(DEFAULT_AUDIT_ROOT, 'reports', 'm0a', 'm0a-results.json'));
    extracted = extractM0aTemplateSkeletons(report, gamesRoot);
  }

  const packages = [
    { file: 'clash-royale.air1', count: 11 },
    { file: 'boxhead.air1', count: 24 },
    { file: 'brick-breaker.air1', count: 8 },
    { file: 'sheep-sheep.air1', count: 2 },
    { file: 'all-games-lk2.air1', count: 45 },
  ];
  for (const pkg of packages) {
    const bytes = readFileSync(path.join(DEFAULT_AUDIT_ROOT, 'reports', 'lk2-prebake', 'bin', pkg.file));
    const ab = new Uint8Array(bytes).buffer;
    const descs = openTemplateDescriptors(ab);
    assert.equal(descs.length, pkg.count);

    let totalSlots = 0;
    for (let i = 0; i < descs.length; i += 1) {
      const d = descs[i];
      // SEC_SLOTS present & non-empty: real component slots from M0a slotDetails.
      assert.equal(d.slots.length, d.slotCount);
      totalSlots += d.slotCount;

      if (extracted) {
        const gDesc = extracted.games.flatMap((g) => g.templates).find((t) => t.templateSourceId === d.templateSourceId);
        assert.ok(gDesc, `template ${d.templateSourceId} found in live source scan`);
        assert.equal(d.slotCount, gDesc.slotDetails.length, `template ${d.templateSourceId} SEC_SLOTS count equals slotDetails count`);
      } else {
        // When source tree is unavailable, cross-check against M0a slotCounts recorded in results JSON below.
        assert.equal(d.slotCount, resultsSlotSumFromReportFallback(pkg.file, i));
      }

      const owners = d.slots.map((s) => s.ownerNodeLocalIndex);
      for (let k = 1; k < owners.length; k += 1) {
        assert.ok(owners[k] >= owners[k - 1], 'slots are ordered by ownerNodeLocalIndex so per-node slices are contiguous');
      }

      const opened = openTemplatePackage(ab, { templateKeyU32: d.templateKeyU32 });
      assert.equal(opened.slotCount, d.slotCount);
      assert.equal(opened.slots.length, d.slotCount);
    }
    void totalSlots;
  }

  // Global 45-template SEC_SLOTS total and exact per-template equality with results JSON slotCounts.
  const allBytes = readFileSync(path.join(DEFAULT_AUDIT_ROOT, 'reports', 'lk2-prebake', 'bin', 'all-games-lk2.air1'));
  const allAb = new Uint8Array(allBytes).buffer;
  const allDescs = openTemplateDescriptors(allAb);
  const resultsJson = JSON.parse(readFileSync(path.join(DEFAULT_AUDIT_ROOT, 'reports', 'lk2-prebake', 'lk2-prebake-results.json'), 'utf8').replace(/\r\n?/g, '\n'));
  let sum = 0;
  for (let i = 0; i < allDescs.length; i += 1) {
    assert.equal(allDescs[i].slotCount, resultsJson.frames[i].slotCounts.TextSlot
      + resultsJson.frames[i].slotCounts.AttrSlot
      + resultsJson.frames[i].slotCounts.ClassSlot
      + resultsJson.frames[i].slotCounts.StyleSlot
      + resultsJson.frames[i].slotCounts.FragmentSlot);
    sum += allDescs[i].slotCount;
  }
  assert.equal(sum, 68, '45 templates total M0a slot count = 68');

  // SEC_NODES.nodeFlags bit0 === 0 across all emitted packages.
  for (const pkg of packages) {
    const bytes = readFileSync(path.join(DEFAULT_AUDIT_ROOT, 'reports', 'lk2-prebake', 'bin', pkg.file));
    const u8 = new Uint8Array(bytes);
    // Decode via openContainer + viewU32.
    const { openContainer } = containerRef;
    const c = openContainer(u8);
    const secNodes = c.sectionByType(0x0004);
    const u32 = c.viewU32(secNodes.index);
    for (let b = 0; b < u32.length; b += 8) {
      assert.equal(u32[b + 7] & 0x01, 0, `${pkg.file} SEC_NODES nodeFlags bit0 (NODE_FLAG_PLACEHOLDER) must be 0`);
    }
  }
});

import * as containerRef from '../../src/ir/container.mjs';

function resultsSlotSumFromReportFallback(fileName, localIdx) {
  const results = JSON.parse(readFileSync(path.join(DEFAULT_AUDIT_ROOT, 'reports', 'lk2-prebake', 'lk2-prebake-results.json'), 'utf8').replace(/\r\n?/g, '\n'));
  if (fileName === 'all-games-lk2.air1') {
    const sc = results.frames[localIdx].slotCounts;
    return sc.TextSlot + sc.AttrSlot + sc.ClassSlot + sc.StyleSlot + sc.FragmentSlot;
  }
  const gameId = fileName.replace(/\.air1$/, '');
  const inGame = results.frames.filter((f) => f.gameId === gameId)[localIdx];
  if (!inGame) return 0;
  const sc = inGame.slotCounts;
  return sc.TextSlot + sc.AttrSlot + sc.ClassSlot + sc.StyleSlot + sc.FragmentSlot;
}

test('computeNextSessionIds respects tombstone highWater after RemoveSubtree via Lk2Session (real wasm)', (t) => {
  const wasm = requireWasm(t);
  if (!wasm) return;
  const allBytes = readFileSync(path.join(DEFAULT_AUDIT_ROOT, 'reports', 'lk2-prebake', 'bin', 'all-games-lk2.air1'));
  const rb = decodeLk2Sections(allBytes);

  const sess = createRealSession(wasm.wasmBytes);
  const base = sess.sendFull({
    treeKey: 'ir:l2:0',
    viewport: { width: 390, height: 844, dpr: 1 },
    roots: [1, 100],
    styles: [{ id: 1, style: { display: 'block', width: '100px', height: '20px' } }],
    texts: [{ id: 1, bundle: { text: '' } }],
    nodes: [
      { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: 100, parentId: null, order: 1, styleId: 1, textRef: 1, tag: 'div' },
    ],
  });
  assert.equal(base.status, 0);

  const removed = sess.sendDelta({ ops: [{ op: 'RemoveSubtree', nodeId: 100 }] });
  assert.equal(removed.status, 0);
  const slot = sess._slots.get('ir:l2:0');
  assert.equal(slot.tree.nodes.has(100), false, 'node 100 deleted from live tree');
  assert.equal(slot.tree.nodes.has(1), true, 'node 1 remains alive');
  assert.ok(slot.highWater >= 100, `highWater stays at tombstone level >= 100, got ${slot.highWater}`);

  // Do NOT pass nodeIdBase explicitly: mount must derive base > highWater and succeed with status=0.
  const mounted = mountPrebakedTemplateOnLk2Session(sess, rb, 0, { poolTreeKey: 'ir:l2:0' });
  assert.equal(mounted.status, 0);
  assert.ok(mounted.meta.nodeIdBase > slot.highWater || mounted.meta.nodeIdBase >= 101, `nodeIdBase ${mounted.meta.nodeIdBase} derived from highWater ${slot.highWater}`);
  assert.ok(mounted.meta.nodeIdBase >= 101);
});
