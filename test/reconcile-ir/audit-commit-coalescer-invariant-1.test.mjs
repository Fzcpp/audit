import test from 'node:test';
import assert from 'node:assert/strict';

import { createCommitQueue, mergeCommitDescriptors } from '../../src/reconcile-ir/commit-coalescer.mjs';

// M1195 invariant hardening for commit-coalescer: invalid descriptors fail
// closed with a clear TypeError, numeric-vs-string host ids no longer alias
// flush counts, hostile committed-html values are rejected instead of
// coerced, and caller mutation of exposed state cannot rewrite the queue.
// Each test is red on the pre-hardening source and green after it.

test('M1195-1 mergeCommitDescriptors rejects non-object next descriptors fail-closed', () => {
  const prev = { html: '<p>a</p>' };
  for (const bad of [undefined, null, 0, 'html', true, () => {}]) {
    assert.throws(
      () => mergeCommitDescriptors(prev, bad),
      (err) => err instanceof TypeError && /next descriptor/.test(err.message),
      `next=${String(bad)} must throw a clear TypeError`,
    );
  }
  // The prev === undefined fast path still returns next unchanged, but an
  // explicitly undefined next must not sail through it either.
  assert.throws(
    () => mergeCommitDescriptors(undefined, undefined),
    (err) => err instanceof TypeError && /next descriptor/.test(err.message),
  );
  // Valid descriptors keep merging exactly as before.
  assert.equal(mergeCommitDescriptors(prev, { html: '<p>b</p>' }).html, '<p>b</p>');
  assert.equal(mergeCommitDescriptors(undefined, prev), prev);
});

test('M1195-2 enqueue rejects a non-object descriptor and keeps pending/state intact', () => {
  const q = createCommitQueue({ flushFn: () => {} });
  q.enqueue('h', { html: '<p>1</p>' });
  const beforeStats = q.snapshotStats();
  for (const bad of [undefined, null, 42, 'x', true]) {
    assert.throws(
      () => q.enqueue('h', bad),
      (err) => err instanceof TypeError && /descriptor/.test(err.message),
      `descriptor=${String(bad)} must throw a clear TypeError`,
    );
    assert.equal(q.getPending('h').html, '<p>1</p>', 'previous pending descriptor intact');
    assert.equal(q.getPendingCount('h'), 1, 'failed enqueue does not bump the coalesce count');
    assert.equal(q.snapshotStats().totalEnqueued, beforeStats.totalEnqueued, 'failed enqueue is not counted');
  }

  // An invalid FIRST descriptor is rejected too (no null entry is queued).
  const q2 = createCommitQueue({ flushFn: () => {} });
  assert.throws(() => q2.enqueue('h', undefined), TypeError);
  assert.equal(q2.hasPending('h'), false);
  // ...and the queue stays usable.
  q2.enqueue('h', { html: '<p>ok</p>' });
  assert.equal(q2.getPending('h').html, '<p>ok</p>');
});

test('M1195-3 flush counts are keyed by the exact host id (no numeric/string aliasing)', () => {
  const q = createCommitQueue({ flushFn: () => {} });
  q.enqueue(2, { html: '<p>num</p>' });
  q.enqueue('2', { html: '<p>str</p>' });
  q.flush(2);
  assert.equal(q.getFlushCount(2), 1);
  assert.equal(q.getFlushCount('2'), 0, 'string host must not inherit the numeric host count');
  assert.equal(q.hasPending('2'), true, 'string host stays pending');
  q.flush('2');
  assert.equal(q.getFlushCount('2'), 1);
  assert.equal(q.getFlushCount(2), 1);
  // The exposed snapshot keys the two hosts distinctly.
  const snap = q.snapshotStats().flushCountByHost;
  assert.equal(snap['2'], 1, 'string host keeps its historical plain snapshot key');
  assert.equal(snap['2:number'], 1, 'numeric host is exposed distinctly in the snapshot');
  // Existing string-only consumers keep working unchanged.
  const q2 = createCommitQueue({ flushFn: () => {} });
  q2.enqueue('host-1', { html: '<span>v</span>' });
  q2.flush();
  assert.equal(q2.flushCountByHost['host-1'], 1);
});

test('M1195-4 non-string/number host ids still count their own flushes', () => {
  const q = createCommitQueue({ flushFn: () => {} });
  const objHost = { id: 1 };
  q.enqueue(objHost, { html: '<p>o</p>' });
  q.flush(objHost);
  assert.equal(q.getFlushCount(objHost), 1, 'object host id keeps its own count');
  assert.equal(q.snapshotStats().totalFlushed, 1);

  const symHost = Symbol('host');
  q.enqueue(symHost, { html: '<p>s</p>' });
  q.flush(symHost);
  assert.equal(q.getFlushCount(symHost), 1, 'Symbol host id keeps its own count');
});

test('M1195-5 setCommittedHtml rejects non-string html fail-closed (no coercion)', () => {
  const q = createCommitQueue({ flushFn: () => {} });
  const committed = '<p>seed</p>';
  q.setCommittedHtml('h', committed);
  let toStringCalls = 0;
  const hostile = {
    toString() { toStringCalls += 1; return '<p>evil</p>'; },
  };
  // Hostile object first, with a literal label so the test itself never
  // stringifies it (String(hostile) would run its toString).
  assert.throws(
    () => q.setCommittedHtml('h', hostile),
    (err) => err instanceof TypeError && /html/.test(err.message),
    'hostile object html must throw a clear TypeError',
  );
  assert.equal(q.getCommittedHtml('h'), committed, 'committed html unchanged after rejection');
  for (const [label, bad] of [['0', 0], ['42', 42], ['false', false], ['[]', []], ['Symbol', Symbol('s')], ['10n', 10n]]) {
    assert.throws(
      () => q.setCommittedHtml('h', bad),
      (err) => err instanceof TypeError && /html/.test(err.message),
      `html=${label} must throw a clear TypeError`,
    );
    assert.equal(q.getCommittedHtml('h'), committed, 'committed html unchanged after rejection');
  }
  assert.equal(toStringCalls, 0, 'caller toString must never run');
  // Valid strings (including empty) and null/undefined-clear keep working.
  q.setCommittedHtml('h', '');
  assert.equal(q.getCommittedHtml('h'), '');
  q.setCommittedHtml('h', '<p>next</p>');
  assert.equal(q.getCommittedHtml('h'), '<p>next</p>');
  q.setCommittedHtml('h', null);
  assert.equal(q.getCommittedHtml('h'), undefined);
});

test('M1195-6 initialHtmlByHost skips undefined/null Map keys (assertHostId contract)', () => {
  const q = createCommitQueue({
    flushFn: () => {},
    initialHtmlByHost: new Map([[undefined, '<p>U</p>'], [null, '<p>N</p>'], ['h', '<p>ok</p>']]),
  });
  assert.equal(q.getCommittedHtml(undefined), undefined, 'undefined host id cannot be seeded');
  assert.equal(q.getCommittedHtml(null), undefined, 'null host id cannot be seeded');
  assert.equal(q.getCommittedHtml('h'), '<p>ok</p>', 'valid entries still seed');
});

test('M1195-7 lastCommittedHtmlByHost is a snapshot: caller mutation cannot rewrite the queue', () => {
  const q = createCommitQueue({ flushFn: () => {} });
  q.enqueue('h', { html: '<p>x</p>' });
  q.flush();
  assert.equal(q.getCommittedHtml('h'), '<p>x</p>');

  const exposed = q.lastCommittedHtmlByHost;
  // The exposed value is a plain snapshot object, not the live internal Map.
  assert.equal(exposed instanceof Map, false, 'exposed committed-html state must not be the live Map');
  exposed.h = '<p>EVIL</p>';
  exposed.injected = '<p>EVIL</p>';
  assert.equal(q.getCommittedHtml('h'), '<p>x</p>', 'mutating the exposed object must not affect the queue');
  assert.equal(q.getCommittedHtml('injected'), undefined);
});

test('M1195-8 patch-slot merge preserves prev keys when next carries explicit undefined', () => {
  const prev = {
    action: 'patch-slots', templateId: 'card', skeletonKey: 'sk_prev', fragmentSlotName: 'body',
    slotUpdates: [{ slotIndexOrName: 0, value: 'a' }],
  };
  const next = {
    action: 'patch-slots', templateId: 'card', skeletonKey: undefined, fragmentSlotName: undefined,
    slotUpdates: [{ slotIndexOrName: 1, value: 'b' }],
  };
  const merged = mergeCommitDescriptors(prev, next);
  assert.equal(merged.action, 'patch-slots');
  assert.equal(merged.skeletonKey, 'sk_prev', 'explicit-undefined skeletonKey must not erase prev');
  assert.equal(merged.fragmentSlotName, 'body', 'explicit-undefined fragmentSlotName must not erase prev');
  assert.equal(merged.slotUpdates.length, 2);
  // A defined next value still wins.
  const next2 = { ...next, skeletonKey: 'sk_next' };
  assert.equal(mergeCommitDescriptors(prev, next2).skeletonKey, 'sk_next');
});

test('M1195-9 failed flush preserves a write re-enqueued during flushFn', () => {
  const seen = [];
  let failOnce = true;
  let queue = null;
  queue = createCommitQueue({
    flushFn: (hostId, descriptor) => {
      seen.push(descriptor && descriptor.v);
      if (hostId === 'a' && failOnce) {
        failOnce = false;
        queue.enqueue('a', { v: 99 });
        throw new Error('flush boom');
      }
    },
  });
  queue.enqueue('a', { v: 1 });
  assert.throws(() => queue.flush(), /flush boom/);
  assert.equal(queue.hasPending('a'), true, 'entry restored after the failed flush');
  assert.equal(queue.getPending('a').v, 99, 'the re-enqueued write must not be discarded');
  const res = queue.flush();
  assert.equal(res.flushedCount, 1);
  assert.deepEqual(seen, [1, 99], 'retry flushes the newer write, never the stale v1 again');
  assert.equal(queue.getFlushCount('a'), 1, 'only the successful flush is counted');
});

test('M1195-10 throwing merge on a valid descriptor still preserves pending and stats', () => {
  const q = createCommitQueue({ flushFn: () => {} });
  q.enqueue('h', { action: 'patch-slots', templateId: 't', slotUpdates: [{ slotIndexOrName: 0, value: 'a' }] });
  const before = q.snapshotStats();

  const evil = { action: 'patch-slots', templateId: 't', slotUpdates: [{ slotIndexOrName: 0, value: 'b' }] };
  Object.defineProperty(evil, 'boom', {
    enumerable: true,
    get() { throw new Error('merge boom'); },
  });
  assert.throws(() => q.enqueue('h', evil), /merge boom/);
  assert.equal(q.getPending('h').slotUpdates[0].value, 'a', 'previous pending descriptor intact');
  assert.equal(q.getPendingCount('h'), 1, 'failed enqueue does not bump the coalesce count');
  assert.equal(q.snapshotStats().totalEnqueued, before.totalEnqueued, 'failed enqueue is not counted');
  assert.equal(q.getCommittedHtml('h'), undefined, 'no baseline was seeded by the failed enqueue');

  q.enqueue('h', { action: 'patch-slots', templateId: 't', slotUpdates: [{ slotIndexOrName: 0, value: 'c' }] });
  assert.equal(q.getPending('h').slotUpdates[0].value, 'c', 'queue still usable after the failure');
});
