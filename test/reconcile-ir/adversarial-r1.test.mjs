import test from 'node:test';
import assert from 'node:assert/strict';

import { createCommitQueue } from '../../src/reconcile-ir/commit-coalescer.mjs';
import {
  classifyFragmentUpdate,
  extractFragmentSkeleton,
} from '../../src/reconcile-ir/slot-fragment-bridge.mjs';

// R1 regressions for the m144-rev-r1 review (P1-1..P1-4). Each test is red on
// the pre-fix sources (tip d9ee7ae) and green after the minimal fixes:
// committed-target reads inside the flush try, committed-baseline rollback on
// a throwing merge enqueue, SMIL `from` URL gate, and void/implied-close
// aware depth counting in inspectHtml.

test('M144-R1-1 flush descriptor getter throw restores the entry and leaves counters untouched', () => {
  const descriptor = { html: '<p>x</p>' };
  Object.defineProperty(descriptor, 'finalHtml', {
    enumerable: true,
    get() { throw new Error('evil-final'); },
  });
  const q = createCommitQueue({ flushFn: () => {} });
  q.enqueue('h', descriptor);
  q.enqueue('other', { html: '<p>other</p>' });

  assert.throws(() => q.flush(), /evil-final/);
  assert.equal(q.hasPending('h'), true, 'entry whose committed-target read throws must be restored, not dropped');
  assert.equal(q.hasPending('other'), true, 'unreached host stays pending');
  assert.equal(q.getFlushCount('h'), 0);
  assert.equal(q.snapshotStats().totalFlushed, 0);
  assert.equal(q.getCommittedHtml('h'), undefined, 'failed flush must not advance committed html');

  // The html getter (second read path in targetHtmlOf) is covered the same way.
  const descriptor2 = {};
  Object.defineProperty(descriptor2, 'html', {
    enumerable: true,
    get() { throw new Error('evil-html'); },
  });
  const q2 = createCommitQueue({ flushFn: () => {} });
  q2.enqueue('h', descriptor2);
  assert.throws(() => q2.flush(), /evil-html/);
  assert.equal(q2.hasPending('h'), true, 'targetHtmlOf getter throw also restores the entry');
  assert.equal(q2.snapshotStats().totalFlushed, 0);
});

test('M144-R1-2 throwing merge enqueue rolls back the committed baseline it seeded', () => {
  const q = createCommitQueue({ flushFn: () => {} });
  q.enqueue('h', { action: 'patch-slots', templateId: 't', slotUpdates: [{ slotIndexOrName: 0, value: 'good' }] });
  const before = q.snapshotStats();

  // baseHtmlOf reads the descriptor twice before merging (seed + merge-context
  // build): the first two reads report a poison baseline, later reads report
  // none, so merging reaches the spread path and the boom getter throws.
  let reads = 0;
  const evil = { action: 'patch-slots', templateId: 't', slotUpdates: [{ slotIndexOrName: 0, value: 'y' }] };
  Object.defineProperty(evil, 'baseHtml', {
    enumerable: true,
    get() { reads += 1; return reads <= 2 ? '<p>POISON</p>' : undefined; },
  });
  Object.defineProperty(evil, 'boom', {
    enumerable: true,
    get() { throw new Error('evil-merge'); },
  });
  assert.throws(() => q.enqueue('h', evil), /evil-merge/);

  assert.equal(reads >= 3, true, 'probe sanity: merge actually read past the seeding reads');
  assert.equal(q.getCommittedHtml('h'), undefined, 'seeded baseline from the failed enqueue must be rolled back');
  assert.equal(q.getPending('h').slotUpdates[0].value, 'good', 'previous pending descriptor intact');
  assert.equal(q.getPendingCount('h'), 1, 'failed enqueue does not bump the coalesce count');
  assert.equal(q.snapshotStats().totalEnqueued, before.totalEnqueued, 'failed enqueue is not counted');

  q.enqueue('h', { action: 'patch-slots', templateId: 't', slotUpdates: [{ slotIndexOrName: 0, value: 'z' }] });
  assert.equal(q.getPending('h').slotUpdates[0].value, 'z', 'queue still usable after the failure');
  assert.equal(q.getCommittedHtml('h'), undefined, 'no baseline was ever legitimately seeded');
});

test('M144-R1-3 SMIL from=javascript: on href animation falls back to L3', () => {
  const tpl = '<svg><a href="/x"><animate attributeName="href" from="${v}"></animate></a></svg>';
  const res = classifyFragmentUpdate({
    templateId: 'icon', fragmentSlotName: 'f',
    oldHtml: '<svg><a href="/x"><animate attributeName="href" from="/a"></animate></a></svg>',
    newHtml: '<svg><a href="/x"><animate attributeName="href" from="javascript:alert(1)"></animate></a></svg>',
    knownTemplates: [tpl],
  });
  assert.equal(res.action, 'fallback-l3', 'SMIL from=javascript: must fall back');
  assert.ok(String(res.reason).startsWith('unsafe-url'), `reason must name the unsafe url: ${res.reason}`);
  assert.equal(res.attrName, 'from', 'the offending attribute is reported');

  // Safe from= values still patch normally (no false positive).
  const safe = classifyFragmentUpdate({
    templateId: 'icon', fragmentSlotName: 'f',
    oldHtml: '<svg><a href="/x"><animate attributeName="href" from="/a"></animate></a></svg>',
    newHtml: '<svg><a href="/x"><animate attributeName="href" from="/b"></animate></a></svg>',
    knownTemplates: [tpl],
  });
  assert.equal(safe.action, 'patch-slots', 'safe SMIL from values patch without reconcile');
});

test('M144-R1-4 flat void-element siblings are not counted as deep nesting', () => {
  const oldHtml = '<img src="a.png">'.repeat(1500);
  const newHtml = '<img src="b.png">'.repeat(1500);
  const res = classifyFragmentUpdate({
    templateId: 'v', fragmentSlotName: 'f', oldHtml, newHtml,
    knownTemplates: ['<img src="${s}">'.repeat(1500)],
  });
  assert.equal(res.action, 'patch-slots', '1500 void siblings have depth 1, not 1500');
  assert.equal(res.slotUpdates.length, 1500);

  const info = extractFragmentSkeleton(newHtml);
  assert.equal(info.malformed, false, 'void siblings must not read as malformed');
  assert.equal(info.slots.length, 1500);

  // Mixed void tags (br/input) behave the same way.
  const mixed = classifyFragmentUpdate({
    templateId: 'v', fragmentSlotName: 'f',
    oldHtml: '<br><input value="a">'.repeat(600),
    newHtml: '<br><input value="b">'.repeat(600),
    knownTemplates: ['<br><input value="${v}">'.repeat(600)],
  });
  assert.equal(mixed.action, 'patch-slots', 'mixed void siblings stay shallow');
});

test('M144-R1-4b truly deep nesting still degrades (depth cap not loosened)', () => {
  const deep = (n, text) => `${'<div>'.repeat(n)}${text}${'</div>'.repeat(n)}`;
  const res = classifyFragmentUpdate({ templateId: 'd', oldHtml: deep(8000, 'a'), newHtml: deep(8000, 'b') });
  assert.equal(res.action, 'fallback-l3');
  assert.equal(res.reason, 'malformed-deeply-nested');

  // A mismatched close must not shrink the counted depth: the 1500 opens
  // after it are still genuinely nested and must exceed the cap.
  const mismatched = '<div><span></div>' + '<div>'.repeat(1500) + 'x';
  const res2 = classifyFragmentUpdate({ templateId: 'd', oldHtml: '<p>a</p>', newHtml: mismatched });
  assert.equal(res2.action, 'fallback-l3');
  assert.equal(res2.reason, 'malformed-deeply-nested', 'mismatched close cannot hide real depth');

  // Unclosed-but-shallow markup keeps its previous classification.
  const res3 = classifyFragmentUpdate({ templateId: 'd', oldHtml: '<p>a</p>', newHtml: '<div><div>x' });
  assert.equal(res3.action, 'fallback-l3');
  assert.equal(res3.reason, 'unknown-skeleton');
});
