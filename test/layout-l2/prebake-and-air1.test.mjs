import test from 'node:test';
import assert from 'node:assert/strict';

import { buildContainer, buildStringsSection, buildStringPool, encodeStringPool } from '../../src/ir/container.mjs';
import {
  SEC_ENV_BIND, SEC_STRINGS, SEC_TEMPLATES, SEC_NODES, SEC_SLOTS,
} from '../../src/ir-loader/format.mjs';
import { buildDeltaInsertTemplate } from '../../src/lk2/frame.mjs';
import { patchNodeIds } from '../../src/ir/lk2-patch.mjs';
import { createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import { createLk2LayoutBridge } from '../../src/layout-l2/bridge.mjs';
import { decodeAir1Templates } from '../../src/layout-l2/descriptor.mjs';
import { requireWasm } from './helpers.mjs';

const VP = { width: 800, height: 600, dpr: 1 };
const EMPTY = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };

function u32Bytes(rows) {
  const flat = rows.flat();
  return Uint8Array.from(new Uint8Array(Uint32Array.from(flat).buffer));
}

test('patchNodeIds patches bridge-owned template bytes without mutating source, and real wasm executes patched 5-byte slots', async (t) => {
  const info = requireWasm(t);
  if (!info) return;

  const session = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 64, treeKeys: ['ir:l2:0', 'ir:l2:1'] });
  const bridge = createLk2LayoutBridge({ lk2Session: session, treeKeyPool: ['ir:l2:0', 'ir:l2:1'] });

  // Mount a host container first via bridge initial Full so node 1 exists on tree_key
  const host = bridge.mount('host', { templateId: 'host', nodes: [{ tag: 'div', style: { display: 'block', width: '300px', height: '200px' } }] });
  assert.equal(host.ok, true);
  const hostKey = bridge.getInstanceState('host').treeKey;
  assert.equal(hostKey, 'ir:l2:0');

  // Prebaked insert template with fixed 5-byte node_id/parent_id slots:
  const tpl = buildDeltaInsertTemplate({
    frameId: 1,
    viewport: VP,
    treeKey: hostKey,
    nodes: [
      { parentLocalIndex: null, order: 1, styleId: 1, textRef: 1, tag: 'div' },
      { parentLocalIndex: 0, order: 0, styleId: 1, textRef: 1, tag: 'div' },
    ],
  });
  const originalTemplateBytes = Uint8Array.from(tpl.bytes);

  // bridge.decodeLk2TemplateBytes patches a COPY (never mutates package/shared buffer)
  const patchedRoot = bridge.decodeLk2TemplateBytes(tpl.bytes, tpl.slots, 10);
  assert.deepEqual(Array.from(tpl.bytes), Array.from(originalTemplateBytes), 'source template bytes untouched');
  assert.notEqual(patchedRoot[0], undefined);

  // Execute via bridge.runPatchedLk2Frame into real wasm kernel
  // Note tpl nodes reference styleId 1 / textRef 1 which already exist in host tree, so insert onto parentId via patched root parentId=1:
  const childTpl = buildDeltaInsertTemplate({
    frameId: 2,
    viewport: VP,
    treeKey: hostKey,
    nodes: [{ parentId: 1, order: 5, styleId: 1, textRef: 1, tag: 'div' }],
  });
  const rawRes = bridge.runPatchedLk2Frame(childTpl, { nodeBaseId: 20, frameId: 500, viewport: VP });
  assert.equal(rawRes.summary.status, 0);
  assert.equal(rawRes.summary.boxCount, 1);
  assert.equal(rawRes.header.frameId, 500);
  // Find inserted node id 20 in returned SoA
  let found = false;
  for (let s = 0; s < rawRes.soa.boxIds.length; s += 1) {
    if (rawRes.soa.boxIds[s] === 20) {
      found = true;
      assert.ok(rawRes.soa.boxRect[s * 4 + 2] > 0);
    }
  }
  assert.equal(found, true, 'patched NodeId 20 appears in real kernel output SoA');

  // Verify patchNodeIds imported from ir/lk2-patch.mjs matches decodeLk2TemplateBytes byte-for-byte
  const direct = tpl.bytes.slice();
  patchNodeIds(direct, 77, tpl.slots);
  const viaBridge = bridge.decodeLk2TemplateBytes(tpl.bytes, tpl.slots, 77);
  assert.deepEqual(Array.from(viaBridge), Array.from(direct));
});

test('decodeAir1Templates reads SEC_TEMPLATES + SEC_NODES + SEC_SLOTS from a real AIR1 container and bridge mounts from it', async (t) => {
  const info = requireWasm(t);
  if (!info) return;

  const strings = ['hud.card', 'div', 'span'];
  const pool = buildStringPool(strings);
  // AIR1 container.mjs exposes buildStringsSection(strings, sectionType)
  const stringsSec = buildStringsSection(strings, SEC_STRINGS);

  const tplRows = [
    // [templateSourceStrIdx, variantKeyStrIdx, variantOfTemplateId, nodeCount, firstNodeIndex, slotCount, firstSlotIndex, flags]
    [0, 0xffffffff, 0xffffffff, 3, 0, 1, 0, 0],
  ];
  const nodeRows = [
    // parentLocalIndex, tagStrIdx, staticClassListStrIdx, childStartIndex, childCount, firstSlotLocalIdx, slotLocalCount, nodeFlags
    [0xffffffff, 1, 1, 0, 2, 0, 1, 0],
    [0, 1, 1, 0, 0, 0, 0, 0],
    [0, 2, 1, 0, 0, 0, 0, 0],
  ];
  const slotRows = [
    // slotKind, ownerNodeLocalIndex, fieldByteOffset, capacity, slotFlags, param0, param1, param2
    [4, 1, 0, 0, 0, 0, 0, 0],
  ];
  void pool; void encodeStringPool;

  const container = buildContainer([
    { sectionType: SEC_TEMPLATES, flags: 0, elementStride: 32, elementCount: 1, bytes: u32Bytes(tplRows) },
    { sectionType: SEC_NODES, flags: 0, elementStride: 32, elementCount: 3, bytes: u32Bytes(nodeRows) },
    { sectionType: SEC_SLOTS, flags: 0, elementStride: 32, elementCount: 1, bytes: u32Bytes(slotRows) },
    stringsSec,
    { sectionType: SEC_ENV_BIND, flags: 0, elementStride: 32, elementCount: 0, bytes: new Uint8Array(0) },
  ]);

  const decoded = decodeAir1Templates(container);
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0].templateId, 'hud.card');
  assert.equal(decoded[0].nodes.length, 3);
  assert.equal(decoded[0].nodes[1].tag, 'div');
  assert.equal(decoded[0].nodes[2].tag, 'span');
  assert.equal(decoded[0].slots.length, 1);
  assert.equal(decoded[0].slots[0].ownerNodeLocalIndex, 1);

  const session = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 64, treeKeys: ['ir:l2:0'] });
  const bridge = createLk2LayoutBridge({ lk2Session: session, treeKeyPool: ['ir:l2:0'] });
  bridge.loadAir1Templates(container);
  // Attach computed styles for AIR1 template nodes via mount options.computed (AIR1 SEC_STYLE_POOL default bytes are optional)
  const res = bridge.mount('air-card', 'hud.card', {
    computed: {
      0: { display: 'block', width: '240px', height: '80px' },
      1: { display: 'block', width: '100px', height: '30px' },
      2: { display: 'block', width: '60px', height: '20px' },
    },
  });
  assert.equal(res.ok, true);
  assert.equal(bridge.getRect('air-card', 1).w, 100);
  assert.equal(bridge.getRect('air-card', 2).w, 60);
});
