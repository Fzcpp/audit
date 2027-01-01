import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { VirtualDocument, createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');

test('VirtualDocument no longer exposes the legacy _dirtyQueue getter', () => {
  const desc = Object.getOwnPropertyDescriptor(VirtualDocument.prototype, '_dirtyQueue');
  assert.equal(desc, undefined, '_dirtyQueue accessor must be removed from the prototype');
  const doc = createVirtualDocument();
  assert.equal('_dirtyQueue' in doc, false);
  assert.equal(doc._dirtyQueue, undefined);
});

test('no source or test file references _dirtyQueue any more', () => {
  const files = [
    'src/air-vnode/document.mjs',
    'src/air-web-boot/boot.mjs',
  ];
  for (const rel of files) {
    const text = readFileSync(join(repoRoot, rel), 'utf8');
    assert.equal(text.includes('_dirtyQueue'), false, `${rel} still mentions _dirtyQueue`);
  }
});

test('official dirty queue API keeps working: dirtyPendingCount / hasPendingDirty / flushDirtyBatch', () => {
  const doc = createVirtualDocument();
  assert.equal(doc.dirtyPendingCount, 0);
  assert.equal(doc.hasPendingDirty(), false);

  const el = doc.createElement('div');
  doc.body.appendChild(el);
  doc.flushDirtyBatch({ notify: false });
  assert.equal(doc.dirtyPendingCount, 0);

  doc.markDirty(el, DIRTY.STYLE);

  assert.equal(doc.dirtyPendingCount, 1);
  assert.equal(doc.hasPendingDirty(), true);
  assert.equal(Array.isArray(doc._dirtyRecords), true);
  assert.equal(doc._dirtyRecords.length, 1);
  assert.equal(doc._dirtyRecords[0].node, el);

  const batch = doc.flushDirtyBatch({ notify: false });
  assert.equal(batch.length, 1);
  assert.equal(doc.dirtyPendingCount, 0);
  assert.equal(doc.hasPendingDirty(), false);
  assert.equal(doc._dirtyRecords.length, 0);
});
