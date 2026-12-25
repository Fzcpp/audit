import test from 'node:test';
import assert from 'node:assert/strict';

import { createCommitQueue, mergeCommitDescriptors } from '../../src/reconcile-ir/commit-coalescer.mjs';
import {
  classifyFragmentUpdate,
  extractFragmentSkeleton,
} from '../../src/reconcile-ir/slot-fragment-bridge.mjs';

// Adversarial audit (M144): determinism, idempotent re-coalescing, partial-failure
// atomicity, key/path aliasing and extreme inputs for audit/src/reconcile-ir.

test('M144-A1 flushFn throw restores the failed entry and leaves counters/committed html untouched', () => {
  const seen = [];
  let failA = true;
  const q = createCommitQueue({
    flushFn: (hostId) => {
      seen.push(hostId);
      if (failA && hostId === 'a') throw new Error('dom write failed');
    },
  });
  q.enqueue('a', { html: '<p>a1</p>' });
  q.enqueue('b', { html: '<p>b1</p>' });

  assert.throws(() => q.flush(), /dom write failed/);
  assert.equal(q.hasPending('a'), true, 'failed host entry must be restored, not dropped');
  assert.equal(q.hasPending('b'), true, 'unreached host stays pending');
  assert.equal(q.getCommittedHtml('a'), undefined, 'failed flush must not advance committed html');
  assert.equal(q.getFlushCount('a'), 0, 'failed flush must not be counted');
  assert.equal(q.snapshotStats().totalFlushed, 0);
  assert.equal(q.snapshotStats().totalEnqueued, 2);

  failA = false;
  const res = q.flush();
  assert.equal(res.flushedCount, 2);
  // a was attempted (and failed) once, then both remaining hosts flush on retry.
  // The failed entry is restored via pending.set(), which re-inserts it at the
  // tail of the pending Map; with the whole batch in flight that makes the
  // retry order b then a. Determinism is preserved (Map insertion order),
  // but the failed host moves behind the hosts that were never reached.
  assert.deepEqual(seen, ['a', 'b', 'a'], 'failed attempt recorded once; retry flushes both hosts (restored entry re-queued at the tail)');
  assert.equal(q.getFlushCount('a'), 1);
  assert.equal(q.getFlushCount('b'), 1);
  assert.equal(q.getCommittedHtml('a'), '<p>a1</p>');
});

test('M144-A2 partial batch failure keeps already-flushed hosts committed and the tail pending', () => {
  let failB = true;
  const q = createCommitQueue({
    flushFn: (hostId) => {
      if (failB && hostId === 'b') throw new Error('b failed');
    },
  });
  q.enqueue('a', { html: '<p>a</p>' });
  q.enqueue('b', { html: '<p>b</p>' });
  q.enqueue('c', { html: '<p>c</p>' });

  assert.throws(() => q.flush(), /b failed/);
  assert.equal(q.getFlushCount('a'), 1, 'a flushed before the failure stays flushed');
  assert.equal(q.getCommittedHtml('a'), '<p>a</p>');
  assert.equal(q.hasPending('a'), false);
  assert.equal(q.hasPending('b'), true, 'failed host restored');
  assert.equal(q.hasPending('c'), true, 'unreached host still pending');
  assert.equal(q.getFlushCount('b'), 0);
  assert.equal(q.snapshotStats().totalFlushed, 1);

  failB = false;
  const res = q.flush();
  assert.equal(res.flushedCount, 2);
  assert.equal(q.getFlushCount('a'), 1, 'a is not re-flushed on retry');
  assert.equal(q.getFlushCount('b'), 1);
  assert.equal(q.getFlushCount('c'), 1);
});

test('M144-A3 re-entrant flush during flushFn is deferred, never crashes or double-flushes', () => {
  const seen = [];
  let innerResult = null;
  let queue = null;
  queue = createCommitQueue({
    flushFn: (hostId) => {
      seen.push(hostId);
      if (hostId === 'first' && innerResult === null) {
        innerResult = queue.flush();
      }
    },
  });
  queue.enqueue('first', { html: '<p>1</p>' });
  queue.enqueue('second', { html: '<p>2</p>' });

  const outer = queue.flush();
  assert.equal(outer.flushedCount, 2, 'outer flush completes the whole batch');
  // Order-sensitive by construction: targets snapshot pending insertion order
  // and the re-entrant flush is deferred, so first/second flush in enqueue order.
  assert.deepEqual(seen, ['first', 'second'], 'each host flushed exactly once, in enqueue order');
  assert.ok(innerResult && innerResult.deferred === true, 're-entrant flush reports deferral');
  assert.equal(innerResult.flushedCount, 0);
  assert.equal(queue.getFlushCount('first'), 1);
  assert.equal(queue.getFlushCount('second'), 1);
  assert.equal(queue.hasPending('first'), false);
  assert.equal(queue.hasPending('second'), false);

  // Re-entrant targeted flush + enqueue: the new entry survives to the next flush.
  const seen2 = [];
  let q2 = null;
  let reentered = false;
  q2 = createCommitQueue({
    flushFn: (hostId) => {
      seen2.push(hostId);
      if (!reentered) {
        reentered = true;
        q2.flush('x');
        q2.enqueue('x', { html: '<p>late</p>' });
      }
    },
  });
  q2.enqueue('x', { html: '<p>early</p>' });
  q2.flush();
  assert.deepEqual(seen2, ['x']);
  assert.equal(q2.hasPending('x'), true, 're-entrant enqueue is not lost');
  q2.flush();
  assert.deepEqual(seen2, ['x', 'x']);
  assert.equal(q2.getFlushCount('x'), 2);
});

test('M144-A4 __proto__/constructor host ids count correctly without polluting prototypes', () => {
  const q = createCommitQueue({ flushFn: () => {} });
  q.enqueue('__proto__', { html: '<p>p</p>' });
  q.enqueue('constructor', { html: '<p>c</p>' });
  const res = q.flush();
  assert.equal(res.flushedCount, 2);
  assert.equal(q.getFlushCount('__proto__'), 1);
  assert.equal(q.getFlushCount('constructor'), 1);
  assert.equal(q.flushCountByHost['__proto__'], 1);
  assert.equal(Object.prototype.hasOwnProperty.call(q.snapshotStats().flushCountByHost, '__proto__'), true);
  assert.equal(q.snapshotStats().flushCountByHost['__proto__'], 1);
  assert.equal({}.polluted, undefined, 'Object.prototype untouched');
});

test('M144-A5 exposed flush counters are snapshots: caller mutation cannot rewrite queue state', () => {
  const q = createCommitQueue({ flushFn: () => {} });
  q.enqueue('x', { html: '<p>x</p>' });
  const res = q.flush();
  res.flushCountByHost.x = 999;
  assert.equal(q.getFlushCount('x'), 1, 'mutating flush() result must not affect the queue');
  q.flushCountByHost.x = 555;
  assert.equal(q.getFlushCount('x'), 1, 'mutating the getter object must not affect the queue');
  q.snapshotStats().flushCountByHost.x = 777;
  assert.equal(q.getFlushCount('x'), 1);
});

test('M144-A6 numeric-string and numeric slot keys alias to the same slot when merging', () => {
  const a = { action: 'patch-slots', templateId: 't', slotUpdates: [{ slotIndexOrName: 0, value: 'a' }] };
  const b = { action: 'patch-slots', templateId: 't', slotUpdates: [{ slotIndexOrName: '0', value: 'b' }] };
  const merged = mergeCommitDescriptors(a, b);
  assert.equal(merged.action, 'patch-slots');
  assert.equal(merged.slotUpdates.length, 1, "slot 0 and slot '0' are the same slot");
  assert.equal(merged.slotUpdates[0].value, 'b', 'later write wins for the aliased slot');

  const c = { action: 'patch-slots', templateId: 't', slotUpdates: [{ slotIndex: 1, value: 'one' }] };
  const d = { action: 'patch-slots', templateId: 't', slotUpdates: [{ slotName: '1', value: 'uno' }] };
  const merged2 = mergeCommitDescriptors(c, d);
  assert.equal(merged2.slotUpdates.length, 1);
  assert.equal(merged2.slotUpdates[0].value, 'uno');
});

test('M144-A7 a merging enqueue that throws leaves pending descriptor and stats untouched', () => {
  const q = createCommitQueue({ flushFn: () => {} });
  q.enqueue('h', { action: 'patch-slots', templateId: 't', slotUpdates: [{ slotIndexOrName: 0, value: 'a' }] });
  const before = q.snapshotStats();

  const evil = { action: 'patch-slots', templateId: 't', slotUpdates: [{ slotIndexOrName: 0, value: 'b' }] };
  Object.defineProperty(evil, 'boom', {
    enumerable: true,
    get() { throw new Error('getter boom'); },
  });
  assert.throws(() => q.enqueue('h', evil), /getter boom/);

  assert.equal(q.getPending('h').slotUpdates[0].value, 'a', 'previous pending descriptor intact');
  assert.equal(q.getPendingCount('h'), 1, 'failed enqueue does not bump the coalesce count');
  assert.equal(q.snapshotStats().totalEnqueued, before.totalEnqueued, 'failed enqueue is not counted');

  q.enqueue('h', { action: 'patch-slots', templateId: 't', slotUpdates: [{ slotIndexOrName: 0, value: 'c' }] });
  assert.equal(q.getPending('h').slotUpdates[0].value, 'c', 'queue still usable after the failure');
});

test('M144-A8 initialHtmlByHost plain-object numeric keys stay readable by string host id', () => {
  const q = createCommitQueue({ flushFn: () => {}, initialHtmlByHost: { 2: '<p>seed</p>' } });
  assert.equal(q.getCommittedHtml('2'), '<p>seed</p>');

  const qMap = createCommitQueue({ flushFn: () => {}, initialHtmlByHost: new Map([[2, '<p>seed2</p>']]) });
  assert.equal(qMap.getCommittedHtml(2), '<p>seed2</p>', 'Map form preserves the caller key type');
});

test('M144-A9 repeated flushes are idempotent no-ops once drained', () => {
  const calls = [];
  const q = createCommitQueue({ flushFn: (h) => calls.push(h) });
  q.enqueue('h', { html: '<p>1</p>' });
  q.flush();
  q.flush();
  q.flush('h');
  q.markGeometryRead('h');
  assert.deepEqual(calls, ['h']);
  assert.equal(q.getFlushCount('h'), 1);
  assert.equal(q.snapshotStats().totalFlushed, 1);
});

test('M144-B1 SMIL animation targets (values/to on href) with javascript: fall back to L3', () => {
  const cases = [
    [
      '<svg><a href="/x"><animate attributeName="href" values="${v}"></animate></a></svg>',
      '<svg><a href="/x"><animate attributeName="href" values="/safe"></animate></a></svg>',
      '<svg><a href="/x"><animate attributeName="href" values="javascript:alert(1)"></animate></a></svg>',
    ],
    [
      '<svg><a><animate attributeName="xlink:href" values="${v}"></animate></a></svg>',
      '<svg><a><animate attributeName="xlink:href" values="/safe"></animate></a></svg>',
      '<svg><a><animate attributeName="xlink:href" values="javascript:alert(1)"></animate></a></svg>',
    ],
    [
      '<svg><a href="/x"><set attributeName="href" to="${v}"></set></a></svg>',
      '<svg><a href="/x"><set attributeName="href" to="/safe"></set></a></svg>',
      '<svg><a href="/x"><set attributeName="href" to="javascript:alert(1)"></set></a></svg>',
    ],
    [
      '<svg><a href="/x"><animate attributeName="href" values="${v}"></animate></a></svg>',
      '<svg><a href="/x"><animate attributeName="href" values="/safe"></animate></a></svg>',
      '<svg><a href="/x"><animate attributeName="href" values="/safe;vbscript:msgbox(1)"></animate></a></svg>',
    ],
  ];
  for (const [tpl, oldHtml, newHtml] of cases) {
    const res = classifyFragmentUpdate({
      templateId: 'icon', fragmentSlotName: 'f', oldHtml, newHtml, knownTemplates: [tpl],
    });
    assert.equal(res.action, 'fallback-l3', `SMIL url injection must fall back: ${newHtml}`);
    assert.ok(String(res.reason).startsWith('unsafe-url'), `reason must name the unsafe url: ${res.reason}`);
  }

  // Safe SMIL target values still patch normally (no false positive).
  const safe = classifyFragmentUpdate({
    templateId: 'icon', fragmentSlotName: 'f',
    oldHtml: '<svg><a href="/x"><animate attributeName="href" values="/a"></animate></a></svg>',
    newHtml: '<svg><a href="/x"><animate attributeName="href" values="/b"></animate></a></svg>',
    knownTemplates: ['<svg><a href="/x"><animate attributeName="href" values="${v}"></animate></a></svg>'],
  });
  assert.equal(safe.action, 'patch-slots', 'safe SMIL values patch without reconcile');
});

test('M144-B2 object data svg+xml (script-capable document) falls back; img src stays inert', () => {
  const res = classifyFragmentUpdate({
    templateId: 'obj', fragmentSlotName: 'f',
    oldHtml: '<object data="ok.svg"></object>',
    newHtml: '<object data="data:image/svg+xml,<svg><script>alert(1)</script></svg>"></object>',
    knownTemplates: ['<object data="${d}"></object>'],
  });
  assert.equal(res.action, 'fallback-l3', 'script-capable svg document in <object data> must fall back');

  const img = classifyFragmentUpdate({
    templateId: 'im', fragmentSlotName: 'f',
    oldHtml: '<img src="a.png">',
    newHtml: '<img src="data:image/svg+xml,<svg><script>alert(1)</script></svg>">',
    knownTemplates: ['<img src="${s}">'],
  });
  assert.equal(img.action, 'patch-slots', 'img loads svg as an inert image; patch stays allowed');
});

test('M144-B3 pathologically deep nesting degrades to fallback-l3 instead of overflowing the stack', () => {
  const deep = (n, text) => `${'<div>'.repeat(n)}${text}${'</div>'.repeat(n)}`;
  for (const n of [8000, 5000]) {
    const res = classifyFragmentUpdate({ templateId: 'd', oldHtml: deep(n, 'a'), newHtml: deep(n, 'b') });
    assert.equal(res.action, 'fallback-l3', `depth ${n} must fall back, not throw`);
    assert.equal(res.reason, 'malformed-deeply-nested');
  }

  // Old side deep, new side shallow: still a clean fallback, no throw from the keyed path.
  const res2 = classifyFragmentUpdate({ templateId: 'd', oldHtml: deep(8000, 'a'), newHtml: '<p>b</p>' });
  assert.equal(res2.action, 'fallback-l3');

  // Unclosed deep opens (no close tags at all).
  const res3 = classifyFragmentUpdate({ templateId: 'd', oldHtml: '<p>a</p>', newHtml: '<div>'.repeat(5000) });
  assert.equal(res3.action, 'fallback-l3');

  // extractFragmentSkeleton reports malformed instead of throwing.
  const info = extractFragmentSkeleton(deep(8000, 'x'));
  assert.equal(info.malformed, true);
  assert.deepEqual(info.slots, []);

  // Legitimately deep but within cap still classifies normally.
  const ok = classifyFragmentUpdate({ templateId: 'd', oldHtml: deep(900, 'a'), newHtml: deep(900, 'b') });
  assert.equal(ok.action, 'patch-slots', 'depth 900 is within the supported envelope');
});

test('M144-B4 __proto__ slot expression cannot swallow the slotMap entry or pollute prototypes', () => {
  const info = extractFragmentSkeleton('<li>hello</li>', { template: '<li>${__proto__}</li>' });
  assert.equal(Object.prototype.hasOwnProperty.call(info.slotMap, '__proto__'), true);
  assert.equal(info.slotMap['__proto__'], 'hello');

  const res = classifyFragmentUpdate({
    templateId: 'l', fragmentSlotName: 'i',
    oldHtml: '<li>one</li>', newHtml: '<li>two</li>',
    knownTemplates: ['<li>${__proto__}</li>'],
  });
  assert.equal(res.action, 'patch-slots');
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf({}), Object.prototype);
});

test('M144-B5 classifyFragmentUpdate is deterministic across repeated identical calls', () => {
  const args = {
    templateId: 'l', fragmentSlotName: 'items',
    oldHtml: '<li data-key="1">a</li>',
    newHtml: '<li data-key="1">a</li><li data-key="2">b</li>',
    knownTemplates: ['<li data-key="${id}">${label}</li>'],
  };
  const r1 = classifyFragmentUpdate(args);
  const r2 = classifyFragmentUpdate(args);
  const r3 = classifyFragmentUpdate({ ...args });
  assert.equal(r1.action, 'keyed-reconcile');
  assert.equal(JSON.stringify(r1.slotUpdates || null), JSON.stringify(r2.slotUpdates || null));
  assert.equal(r1.skeletonKey, r2.skeletonKey);
  assert.equal(r1.skeletonKey, r3.skeletonKey);
  assert.equal(r1.newHtml, r2.newHtml);
});

test('M144-B6 bare-string knownTemplates is accepted as a single template', () => {
  const res = classifyFragmentUpdate({
    templateId: 't',
    oldHtml: '<div class="a" title="one"><i>x</i></div>',
    newHtml: '<div class="a" title="two"><i>x</i></div>',
    knownTemplates: '<div class="a" title="${t}"><i>${txt}</i></div>',
  });
  assert.equal(res.action, 'patch-slots');
  assert.equal(res.slotUpdates.length, 1);
  assert.equal(res.slotUpdates[0].value, 'two');
});
