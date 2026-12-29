import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { parseHtml } from '../../src/reconcile/skeleton.mjs';
import { createCommitQueue, mergeCommitDescriptors } from '../../src/reconcile-ir/commit-coalescer.mjs';

function serializeConcrete(node) {
  if (node.type === 'text') return node.text;
  let attrs = '';
  if (node.classes && node.classes.length) attrs += ` class="${node.classes.join(' ')}"`;
  for (const k of Object.keys(node.attrs || {})) attrs += ` ${k}="${node.attrs[k]}"`;
  const kids = (node.children || []).map(serializeConcrete).join('');
  return `<${node.tag}${attrs}>${kids}</${node.tag}>`;
}

// Test-side adapter: applies bridge descriptors sequentially to a committed HTML string.
function applyDescriptorToHtml(currentHtml, descriptor) {
  if (descriptor.action === 'composed') {
    let html = currentHtml;
    for (const step of descriptor.steps) html = applyDescriptorToHtml(html, step);
    return html;
  }
  if (descriptor.action === 'keyed-reconcile') {
    // Apply by rendering from the reconcile plan's target tree (same children topology as ops).
    const root = descriptor.tree || (descriptor.childrenPlan && descriptor.childrenPlan.tree);
    return root.children.map(serializeConcrete).join('');
  }
  if (descriptor.action === 'patch-slots') {
    const root = parseHtml(currentHtml);
    const textNodes = [];
    const walk = (n) => {
      if (n.type === 'text') textNodes.push(n);
      for (const c of n.children || []) walk(c);
    };
    for (const c of root.children) walk(c);
    for (const u of descriptor.slotUpdates) {
      if (u.kind === 'text') textNodes[u.slotIndex].text = u.value;
    }
    return root.children.map(serializeConcrete).join('');
  }
  if (typeof descriptor.html === 'string') return descriptor.html;
  throw new Error(`unsupported descriptor action in test adapter: ${descriptor.action}`);
}

function createSpyFlush(returnValue) {
  const calls = [];
  const fn = (hostId, descriptor) => {
    calls.push({ hostId, descriptor });
    return returnValue;
  };
  return { fn, calls };
}

test('same host enqueued 5 times in one frame flushes exactly once with final intent', () => {
  const spy = createSpyFlush();
  const queue = createCommitQueue({ flushFn: spy.fn, clock: () => 123 });

  for (let i = 1; i <= 5; i += 1) {
    queue.enqueue('host-1', { html: `<span>v${i}</span>`, seq: i });
  }
  assert.equal(spy.calls.length, 0, 'no flush before window closes');
  assert.equal(queue.hasPending('host-1'), true);
  assert.equal(queue.getPendingCount('host-1'), 5);

  const res = queue.flush();
  assert.equal(res.flushedCount, 1);
  assert.equal(res.coalescedCount, 4);
  assert.equal(spy.calls.length, 1);
  assert.equal(spy.calls[0].hostId, 'host-1');
  assert.equal(spy.calls[0].descriptor.html, '<span>v5</span>');
  assert.equal(spy.calls[0].descriptor.seq, 5);
  assert.equal(res.descriptors.length, 1);
  assert.equal(queue.flushCountByHost['host-1'], 1);
  assert.equal(res.flushCountByHost['host-1'], 1);

  const emptyAgain = queue.flush();
  assert.equal(emptyAgain.flushedCount, 0);
  assert.equal(emptyAgain.coalescedCount, 0);
  assert.deepEqual(emptyAgain.descriptors, []);
  assert.equal(spy.calls.length, 1, 'clean host is never re-flushed');
  assert.equal(queue.flushCountByHost['host-1'], 1);
});

test('geometry read flushes only target host immediately and preserves cross-host isolation', () => {
  const spy = createSpyFlush();
  const queue = createCommitQueue({ flushFn: spy.fn });

  // Host B has pending writes before A's geometry read.
  queue.enqueue('B', { html: 'b-1' });
  queue.enqueue('B', { html: 'b-2' });
  queue.enqueue('A', { html: 'a-1' });

  const geom = queue.markGeometryRead('A');
  assert.equal(geom.flushedCount, 1);
  assert.equal(geom.coalescedCount, 0);
  assert.equal(geom.descriptors.length, 1);
  assert.equal(geom.descriptors[0].html, 'a-1');
  assert.equal(spy.calls.length, 1, 'geometry read committed A immediately');
  assert.equal(spy.calls[0].hostId, 'A');
  assert.equal(queue.flushCountByHost.A, 1);
  assert.equal(queue.flushCountByHost.B === undefined, true, 'B must not be flushed by A geometry read');
  assert.equal(queue.hasPending('B'), true, 'B writes stay queued');
  assert.equal(queue.hasPending('A'), false);

  // Host A writes again, then end-of-frame flush commits both A (2nd time) and B (1st and only time).
  queue.enqueue('A', { html: 'a-2' });
  const endFrame = queue.flush();
  assert.equal(endFrame.flushedCount, 2);
  assert.equal(spy.calls.length, 3);
  assert.equal(spy.calls[1].hostId, 'B');
  assert.equal(spy.calls[1].descriptor.html, 'b-2');
  assert.equal(spy.calls[2].hostId, 'A');
  assert.equal(spy.calls[2].descriptor.html, 'a-2');
  assert.equal(queue.flushCountByHost.A, 2, 'A flushed exactly twice');
  assert.equal(queue.flushCountByHost.B, 1, 'B flushed exactly once at final flush');
});

test('mission A/B sequence also works when B is written after A geometry read and flushed by flush(B)', () => {
  const spy = createSpyFlush();
  const queue = createCommitQueue({ flushFn: spy.fn });

  queue.enqueue('A', { html: 'a1' });
  queue.markGeometryRead('A'); // flush A once
  queue.enqueue('A', { html: 'a2' });
  queue.enqueue('B', { html: 'b1' });
  assert.equal(queue.hasPending('A'), true);

  const bOnly = queue.flush('B');
  assert.equal(bOnly.flushedCount, 1);
  assert.equal(bOnly.descriptors[0].html, 'b1');

  const aLater = queue.flush('A');
  assert.equal(aLater.flushedCount, 1);
  assert.equal(aLater.descriptors[0].html, 'a2');
  assert.equal(queue.flushCountByHost.A, 2);
  assert.equal(queue.flushCountByHost.B, 1);
});

test('consecutive FragmentSlot patch-slots writes merge per slot keeping each slot final value', () => {
  const spy = createSpyFlush();
  const queue = createCommitQueue({ flushFn: spy.fn });

  queue.enqueue('slot-host', {
    action: 'patch-slots',
    templateId: 'card',
    fragmentSlotName: 'body',
    skeletonKey: 'sk_card',
    requiresReconcile: false,
    slotUpdates: [
      { slotIndexOrName: 0, value: 'title-1' },
      { slotIndexOrName: 1, value: 'desc-1' },
    ],
  });
  queue.enqueue('slot-host', {
    action: 'patch-slots',
    templateId: 'card',
    fragmentSlotName: 'body',
    skeletonKey: 'sk_card',
    requiresReconcile: false,
    slotUpdates: [{ slotIndexOrName: 0, value: 'title-2' }],
  });
  queue.enqueue('slot-host', {
    action: 'patch-slots',
    templateId: 'card',
    fragmentSlotName: 'body',
    skeletonKey: 'sk_card',
    requiresReconcile: false,
    slotUpdates: [
      { slotIndexOrName: 1, value: 'desc-3' },
      { slotIndexOrName: 2, value: 'badge-3' },
    ],
  });

  const res = queue.flush('slot-host');
  assert.equal(res.flushedCount, 1);
  assert.equal(spy.calls.length, 1);
  const merged = spy.calls[0].descriptor;
  assert.equal(merged.action, 'patch-slots');
  assert.equal(merged.templateId, 'card');
  assert.equal(merged.slotUpdates.length, 3, 'three distinct slots retained once each');
  const bySlot = new Map(merged.slotUpdates.map((u) => [u.slotIndexOrName, u.value]));
  assert.equal(bySlot.get(0), 'title-2');
  assert.equal(bySlot.get(1), 'desc-3');
  assert.equal(bySlot.get(2), 'badge-3');
  assert.equal(res.coalescedCount, 2);
});

test('mergeCommitDescriptors does not mix incompatible templates or non-slot intents', () => {
  const a = { action: 'patch-slots', templateId: 't1', skeletonKey: 's1', slotUpdates: [{ slotIndexOrName: 0, value: 'a' }] };
  const bDifferentTpl = { action: 'patch-slots', templateId: 't2', skeletonKey: 's2', slotUpdates: [{ slotIndexOrName: 0, value: 'b' }] };
  const diffTplMerged = mergeCommitDescriptors(a, bDifferentTpl);
  assert.equal(diffTplMerged.action, 'composed');
  assert.equal(diffTplMerged.steps.length, 2);

  const keyed = { action: 'keyed-reconcile', templateId: 't1', ops: [{ op: 'insertBefore' }] };
  const keyedMerged = mergeCommitDescriptors(a, keyed);
  assert.equal(keyedMerged.action, 'composed');
  assert.equal(keyedMerged.steps.length, 2);
  assert.equal(keyedMerged.steps[0], a);
  assert.equal(keyedMerged.steps[1], keyed);

  const afterKeyed = { action: 'patch-slots', templateId: 't1', skeletonKey: 's1', slotUpdates: [{ slotIndexOrName: 0, value: 'z' }] };
  const mergedAfterKeyed = mergeCommitDescriptors(keyed, afterKeyed);
  assert.equal(mergedAfterKeyed.action, 'composed');
  assert.equal(mergedAfterKeyed.steps.length, 2);
  assert.equal(mergedAfterKeyed.steps[0], keyed);
  assert.equal(mergedAfterKeyed.steps[1], afterKeyed);
});

test('P1-2 regression: chained classifyFragmentUpdate h0->h1->h2 never drops intermediate structure', async () => {
  const { classifyFragmentUpdate } = await import('../../src/reconcile-ir/slot-fragment-bridge.mjs');
  const knownTemplates = ['<li><span>${label}</span></li>'];
  // Also test bare <li> text fragments matching reviewer exact h0/h1/h2 shape.
  const itemTpl = '<li>${label}</li>';

  for (const [h0, h1, h2, kt] of [
    ['<li>a</li>', '<li>a</li><li>b</li>', '<li>a</li><li>B-final</li>', [itemTpl]],
    ['<ul><li>a</li></ul>', '<ul><li>a</li><li>b</li></ul>', '<ul><li>a</li><li>B-final</li></ul>', ['<li>${label}</li>']],
  ]) {
    const d1 = classifyFragmentUpdate({ templateId: 'list', fragmentSlotName: 'items', oldHtml: h0, newHtml: h1, knownTemplates: kt });
    assert.equal(d1.action, 'keyed-reconcile', 'h0->h1 must be keyed-reconcile');
    const d2 = classifyFragmentUpdate({ templateId: 'list', fragmentSlotName: 'items', oldHtml: h1, newHtml: h2, knownTemplates: kt });
    assert.equal(d2.action, 'patch-slots', 'h1->h2 must be patch-slots');
    assert.equal(d2.slotUpdates[0].slotIndex, 1, 'reviewer repro: text slotIndex for second li text is 1 (0 is first li text)');

    const flushed = [];
    const q = createCommitQueue({ flushFn: (hostId, desc) => flushed.push({ hostId, desc }) });
    q.enqueue('H', d1);
    q.enqueue('H', d2);
    const res = q.flush();
    assert.equal(res.flushedCount, 1, 'single flush for host H');
    assert.equal(flushed.length, 1, 'flushFn called at most once per host per flush');
    assert.equal(flushed[0].desc.action, 'composed', 'cross-baseline chain preserved as composed steps');
    assert.equal(flushed[0].desc.steps.length, 2, 'both d1 and d2 preserved in order');

    const finalHtml = applyDescriptorToHtml(h0, flushed[0].desc);
    assert.equal(finalHtml, h2, 'applying merged result to committed h0 yields exact h2');
    assert.equal(q.getCommittedHtml('H'), h2, 'lastCommittedHtmlByHost tracked to h2');

    // Next frame case A: chain patches computed on uncommitted intermediate states preserve ordered steps.
    const h3 = h2.replace('B-final', 'B-next');
    const d3 = classifyFragmentUpdate({ templateId: 'list', fragmentSlotName: 'items', oldHtml: h2, newHtml: h3, knownTemplates: kt });
    const h4 = h3.replace('B-next', 'B-last');
    const d4 = classifyFragmentUpdate({ templateId: 'list', fragmentSlotName: 'items', oldHtml: h3, newHtml: h4, knownTemplates: kt });
    q.enqueue('H', d3);
    q.enqueue('H', d4);
    const res2 = q.flush();
    assert.equal(res2.flushedCount, 1);
    const chained = res2.descriptors[0];
    assert.equal(chained.action, 'composed');
    assert.equal(chained.steps.length, 2, 'different baselines stay ordered without merging');
    assert.equal(applyDescriptorToHtml(h2, chained), h4);

    // Next frame case B: both slot patches carry the SAME current committed baseline (lastCommittedHtml) -> safely collapse.
    const committedNow = q.getCommittedHtml('H');
    assert.equal(committedNow, h4);
    const b1 = { action: 'patch-slots', templateId: 'list', skeletonKey: 'sk', baseHtml: h4, newHtml: 'x', slotUpdates: [{ slotIndexOrName: 1, value: 'B-mid', kind: 'text' }] };
    const b2 = { action: 'patch-slots', templateId: 'list', skeletonKey: 'sk', baseHtml: h4, newHtml: 'y', slotUpdates: [{ slotIndexOrName: 1, value: 'B-final2', kind: 'text' }] };
    q.enqueue('H', b1);
    q.enqueue('H', b2);
    const res3 = q.flush();
    assert.equal(res3.flushedCount, 1);
    assert.equal(res3.descriptors[0].action, 'patch-slots');
    assert.equal(res3.descriptors[0].slotUpdates[0].value, 'B-final2');
  }
});

test('P1-2 two consecutive keyed-reconcile writes preserve ordered composed steps instead of losing d1', async () => {
  const { classifyFragmentUpdate } = await import('../../src/reconcile-ir/slot-fragment-bridge.mjs');
  const kt = ['<li data-key="${id}">${label}</li>'];
  const h0 = '<li data-key="1">a</li>';
  const h1 = '<li data-key="1">a</li><li data-key="2">b</li>';
  const h2 = '<li data-key="2">b</li><li data-key="3">c</li><li data-key="1">a</li>';
  const d1 = classifyFragmentUpdate({ templateId: 'l', oldHtml: h0, newHtml: h1, knownTemplates: kt });
  const d2 = classifyFragmentUpdate({ templateId: 'l', oldHtml: h1, newHtml: h2, knownTemplates: kt });
  assert.equal(d1.action, 'keyed-reconcile');
  assert.equal(d2.action, 'keyed-reconcile');

  const q = createCommitQueue({ flushFn: () => {} });
  q.enqueue('H', d1);
  q.enqueue('H', d2);
  const out = q.flush();
  assert.equal(out.flushedCount, 1);
  assert.equal(out.descriptors[0].action, 'composed');
  assert.equal(out.descriptors[0].steps.length, 2);
  assert.equal(applyDescriptorToHtml(h0, out.descriptors[0]), h2);
});

test('flush order is stable insertion order and re-entrant enqueue during flush is deferred safely', () => {
  const order = [];
  let queue = null;
  const flushFn = (hostId, desc) => {
    order.push(`${hostId}:${desc.v}`);
    if (hostId === 'first' && desc.v === 10) {
      queue.enqueue('first', { v: 99 });
    }
  };
  queue = createCommitQueue({ flushFn });

  queue.enqueue('first', { v: 1 });
  queue.enqueue('second', { v: 2 });
  queue.enqueue('first', { v: 10 }); // keeps first insertion position

  const r1 = queue.flush();
  assert.equal(r1.flushedCount, 2);
  assert.deepEqual(order, ['first:10', 'second:2']);
  assert.equal(queue.hasPending('first'), true, 're-entrant write stays for next window');

  const r2 = queue.flush();
  assert.equal(r2.flushedCount, 1);
  assert.deepEqual(order, ['first:10', 'second:2', 'first:99']);
  assert.equal(queue.flushCountByHost.first, 2);
  assert.equal(queue.flushCountByHost.second, 1);
});

test('commit-coalescer source is pure browser-safe JS with LF line endings', () => {
  const fileUrl = new URL('../../src/reconcile-ir/commit-coalescer.mjs', import.meta.url);
  const raw = readFileSync(fileURLToPath(fileUrl), 'utf8');
  assert.equal(raw.includes('\r'), false, 'source uses LF only');
  const source = raw.replace(/\r\n?/g, '\n');
  assert.equal(/from\s+['"]node:/.test(source), false);
  assert.equal(/\brequire\s*\(/.test(source), false);
  assert.equal(source.includes('eval('), false);
  assert.equal(source.includes('new Function'), false);
  assert.equal(source.includes('TextEncoder'), false);
  assert.equal(source.includes('TextDecoder'), false);
  assert.equal(source.includes('dom-' + 'bridge'), false);
});
