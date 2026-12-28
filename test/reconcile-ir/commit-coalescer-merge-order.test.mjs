import test from 'node:test';
import assert from 'node:assert/strict';

import { createCommitQueue, mergeCommitDescriptors } from '../../src/reconcile-ir/commit-coalescer.mjs';

// M1326 property coverage for commit-coalescer: coalescing DOM/IR ops for a host
// must preserve sequential semantics. 30 deterministic random op sequences over
// 3 hosts compare the state produced by applying flushed (merged) descriptors
// against applying every enqueued descriptor directly in order; a second flush
// after draining must be an idempotent no-op. Helpers are self-contained.

const HOSTS = ['host-a', 'host-b', 'host-c'];
const SLOT_IDS = [0, 1, 2];
const VALUES = ['a', 'b', 'c', 'd', 'e'];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

function htmlForSlots(slots) {
  let inner = '';
  for (const id of SLOT_IDS) inner += `<span data-slot="${id}">${slots[id]}</span>`;
  return `<div data-tpl="card">${inner}</div>`;
}

function slotsFromHtml(html) {
  const slots = {};
  const re = /<span data-slot="(\d+)">([^<]*)<\/span>/g;
  let match;
  while ((match = re.exec(html)) !== null) slots[match[1]] = match[2];
  return slots;
}

function randomSlots(rng) {
  const slots = {};
  for (const id of SLOT_IDS) slots[id] = pick(rng, VALUES);
  return slots;
}

// Mirrors slot key resolution in the coalescer: every supported spelling of a
// slot id canonicalizes to the same slot key.
function updateSlotId(update, index) {
  let raw;
  if (update.slotIndexOrName !== undefined && update.slotIndexOrName !== null) raw = update.slotIndexOrName;
  else if (update.slotIndex !== undefined && update.slotIndex !== null) raw = update.slotIndex;
  else if (update.slotName !== undefined && update.slotName !== null) raw = update.slotName;
  else if (update.name !== undefined && update.name !== null) raw = update.name;
  else return `#${index}`;
  if (typeof raw === 'string' && /^-?\d+$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && String(n) === raw) return String(n);
  }
  return String(raw);
}

function applySlotUpdates(currentHtml, slotUpdates) {
  const slots = slotsFromHtml(currentHtml);
  slotUpdates.forEach((update, index) => {
    slots[updateSlotId(update, index)] = update.value;
  });
  return htmlForSlots(slots);
}

function applyDescriptor(currentHtml, descriptor) {
  if (!descriptor || typeof descriptor !== 'object') {
    throw new Error('applyDescriptor: descriptor must be an object');
  }
  if (descriptor.action === 'composed') {
    let html = currentHtml;
    for (const step of descriptor.steps) html = applyDescriptor(html, step);
    return html;
  }
  if (descriptor.action === 'patch-slots') {
    return applySlotUpdates(currentHtml, descriptor.slotUpdates);
  }
  if (typeof descriptor.newHtml === 'string') return descriptor.newHtml;
  if (typeof descriptor.html === 'string') return descriptor.html;
  throw new Error(`applyDescriptor: unsupported descriptor action ${String(descriptor.action)}`);
}

function randomUpdates(rng) {
  const count = 1 + Math.floor(rng() * 3);
  const updates = [];
  for (let i = 0; i < count; i += 1) {
    const id = pick(rng, SLOT_IDS);
    const value = pick(rng, VALUES);
    const spelling = Math.floor(rng() * 4);
    if (spelling === 0) updates.push({ slotIndexOrName: rng() < 0.5 ? id : String(id), value });
    else if (spelling === 1) updates.push({ slotIndex: id, value });
    else if (spelling === 2) updates.push({ slotName: String(id), value });
    else updates.push({ slotIndexOrName: id, value, kind: 'text' });
  }
  return updates;
}

function randomDescriptor(rng, { frameStartHtml, liveHtml }) {
  const roll = Math.floor(rng() * 10);
  if (roll < 2) {
    return { html: htmlForSlots(randomSlots(rng)) };
  }
  if (roll < 4) {
    return {
      action: 'patch-slots',
      templateId: 'card',
      fragmentSlotName: 'body',
      skeletonKey: 'sk_card',
      slotUpdates: randomUpdates(rng),
    };
  }
  if (roll < 8) {
    const base = rng() < 0.5 ? frameStartHtml : liveHtml;
    const slotUpdates = randomUpdates(rng);
    return {
      action: 'patch-slots',
      templateId: 'card',
      fragmentSlotName: 'body',
      skeletonKey: 'sk_card',
      baseHtml: base,
      newHtml: applySlotUpdates(base, slotUpdates),
      slotUpdates,
    };
  }
  if (roll < 9) {
    return {
      action: 'keyed-reconcile',
      templateId: 'card',
      fragmentSlotName: 'body',
      baseHtml: rng() < 0.5 ? frameStartHtml : liveHtml,
      newHtml: htmlForSlots(randomSlots(rng)),
    };
  }
  return {
    oldHtml: rng() < 0.5 ? frameStartHtml : liveHtml,
    newHtml: htmlForSlots(randomSlots(rng)),
  };
}

test('M1326 property: 30 random coalesced op sequences over 3 hosts match direct sequential apply', () => {
  const SEQUENCES = 30;
  const observed = { coalesced: 0, composed: 0, multiStep: 0, multiSlotMerge: 0 };

  for (let seq = 0; seq < SEQUENCES; seq += 1) {
    const rng = mulberry32(0x13260000 + seq * 7919);
    const initial = {};
    for (const host of HOSTS) initial[host] = htmlForSlots(randomSlots(rng));
    const sequential = { ...initial };
    const flushed = { ...initial };
    const emitted = [];
    const queue = createCommitQueue({
      flushFn: (hostId, descriptor) => {
        emitted.push({ hostId, descriptor });
        flushed[hostId] = applyDescriptor(flushed[hostId], descriptor);
        if (descriptor.action === 'composed') observed.composed += 1;
        if (descriptor.action === 'composed' && descriptor.steps.length > 1) observed.multiStep += 1;
        if (descriptor.action === 'patch-slots' && descriptor.slotUpdates.length > 1) observed.multiSlotMerge += 1;
      },
      initialHtmlByHost: new Map(HOSTS.map((host) => [host, initial[host]])),
    });

    const frameCount = 2 + Math.floor(rng() * 3);
    for (let frame = 0; frame < frameCount; frame += 1) {
      const frameStart = { ...sequential };
      const opsInFrame = 1 + Math.floor(rng() * 4);
      for (let k = 0; k < opsInFrame; k += 1) {
        const host = pick(rng, HOSTS);
        const descriptor = randomDescriptor(rng, {
          frameStartHtml: frameStart[host],
          liveHtml: sequential[host],
        });
        sequential[host] = applyDescriptor(sequential[host], descriptor);
        queue.enqueue(host, descriptor);
        if (rng() < 0.2) {
          const geom = queue.markGeometryRead(host);
          assert.equal(
            flushed[host],
            sequential[host],
            `seq ${seq} frame ${frame}: geometry read of ${host} must commit every op enqueued so far (flushedCount=${geom.flushedCount})`,
          );
        }
      }

      const res = queue.flush();
      for (const host of HOSTS) {
        assert.equal(
          flushed[host],
          sequential[host],
          `seq ${seq} frame ${frame} host ${host}: coalesced descriptors ${JSON.stringify(res.descriptors)} must match direct sequential apply`,
        );
      }

      // Double flush idempotence: a drained queue must not re-emit or mutate state.
      const emittedBefore = emitted.length;
      const again = queue.flush();
      assert.equal(again.flushedCount, 0, `seq ${seq} frame ${frame}: second flush emits nothing`);
      assert.equal(again.coalescedCount, 0, `seq ${seq} frame ${frame}: second flush coalesces nothing`);
      assert.deepEqual(again.descriptors, [], `seq ${seq} frame ${frame}: second flush descriptor list is empty`);
      assert.equal(emitted.length, emittedBefore, `seq ${seq} frame ${frame}: second flush never calls flushFn`);
      for (const host of HOSTS) {
        assert.equal(flushed[host], sequential[host], `seq ${seq} frame ${frame} host ${host}: state unchanged by second flush`);
      }
    }

    for (const host of HOSTS) {
      assert.equal(flushed[host], sequential[host], `seq ${seq} final state for ${host} must match direct sequential apply`);
    }
    observed.coalesced += queue.snapshotStats().totalCoalesced;
  }

  assert.ok(observed.coalesced > 0, `property must exercise coalescing (got ${JSON.stringify(observed)})`);
  assert.ok(observed.multiSlotMerge > 0, `property must exercise multi-slot merges (got ${JSON.stringify(observed)})`);
  assert.ok(observed.multiStep > 0, `property must exercise preserved multi-step chains (got ${JSON.stringify(observed)})`);
});

test('M1326 regression: a baseline-carrying patch-slots enqueue must not drop earlier pending writes', () => {
  const h0 = htmlForSlots({ 0: 'z', 1: 'z', 2: 'z' });
  const mkPatch = (slotId, value) => {
    const slotUpdates = [{ slotIndexOrName: slotId, value }];
    return {
      action: 'patch-slots',
      templateId: 'card',
      fragmentSlotName: 'body',
      skeletonKey: 'sk_card',
      baseHtml: h0,
      newHtml: applySlotUpdates(h0, slotUpdates),
      slotUpdates,
    };
  };

  // mergeCommitDescriptors directly: both patches carry the committed baseline.
  const merged = mergeCommitDescriptors(mkPatch(0, 'A'), mkPatch(1, 'B'), { lastCommittedHtml: h0 });
  assert.equal(merged.action, 'patch-slots');
  const mergedSlots = new Map(merged.slotUpdates.map((u) => [updateSlotId(u, 0), u.value]));
  assert.equal(mergedSlots.get('0'), 'A', 'earlier slot update must survive');
  assert.equal(mergedSlots.get('1'), 'B', 'later slot update wins for its own slot');
  assert.equal(applyDescriptor(h0, merged), htmlForSlots({ 0: 'A', 1: 'B', 2: 'z' }));

  // Same sequence through the queue: two frames' worth of ops relative to committed h0.
  const flushing = [];
  const q = createCommitQueue({
    flushFn: (hostId, descriptor) => flushing.push({ hostId, descriptor }),
    initialHtmlByHost: new Map([['h', h0]]),
  });
  q.enqueue('h', mkPatch(0, 'A'));
  q.enqueue('h', mkPatch(1, 'B'));
  q.enqueue('h', mkPatch(2, 'C'));
  const res = q.flush('h');
  assert.equal(res.flushedCount, 1);
  assert.equal(flushing.length, 1);
  assert.equal(
    applyDescriptor(h0, flushing[0].descriptor),
    htmlForSlots({ 0: 'A', 1: 'B', 2: 'C' }),
    'all three pending slot writes relative to the committed baseline must land',
  );
  assert.equal(q.getPending('h'), undefined);

  // A pending full-innerHTML write followed by a committed-baseline slot patch must also preserve order.
  const fullHtml = htmlForSlots({ 0: 'X', 1: 'Y', 2: 'Z' });
  const order = [];
  const q2 = createCommitQueue({
    flushFn: (hostId, descriptor) => order.push({ hostId, descriptor }),
    initialHtmlByHost: new Map([['h', h0]]),
  });
  q2.enqueue('h', { html: fullHtml });
  q2.enqueue('h', mkPatch(1, 'Q'));
  q2.flush('h');
  assert.equal(order.length, 1);
  assert.equal(
    applyDescriptor(h0, order[0].descriptor),
    htmlForSlots({ 0: 'X', 1: 'Q', 2: 'Z' }),
    'slot patch after a pending full write applies on top of the full write',
  );

  // A full-state replacement relative to the committed baseline legitimately supersedes pending partial patches.
  const replacement = {
    action: 'keyed-reconcile',
    templateId: 'card',
    fragmentSlotName: 'body',
    baseHtml: h0,
    newHtml: htmlForSlots({ 0: 'N', 1: 'N', 2: 'N' }),
  };
  const mergedReplace = mergeCommitDescriptors(mkPatch(0, 'A'), replacement, { lastCommittedHtml: h0 });
  assert.equal(mergedReplace.action, 'keyed-reconcile');
  assert.equal(applyDescriptor(h0, mergedReplace), replacement.newHtml);
});

test('M1326 regression r2: noop / fallback-l3 carrying committed-baseline fields must not drop pending writes', () => {
  const h0 = htmlForSlots({ 0: 'z', 1: 'z', 2: 'z' });
  const prevPatch = {
    action: 'patch-slots',
    templateId: 'card',
    fragmentSlotName: 'body',
    skeletonKey: 'sk_card',
    baseHtml: h0,
    newHtml: applySlotUpdates(h0, [{ slotIndexOrName: 0, value: 'A' }]),
    slotUpdates: [{ slotIndexOrName: 0, value: 'A' }],
  };

  // noop carrying stale baseHtml/newHtml fields (e.g. via ...extra spread).
  const noopNext = { action: 'noop', reason: 'same-html', baseHtml: h0, newHtml: h0 };
  const mergedNoop = mergeCommitDescriptors(prevPatch, noopNext, { lastCommittedHtml: h0 });
  assert.notEqual(mergedNoop, noopNext, 'noop must never supersede pending work');
  assert.equal(applyDescriptor(h0, mergedNoop) !== undefined, true);
  // Applying noop as a no-op step preserves prev effect: composed contains prev patch.
  assert.equal(mergedNoop.action, 'composed');
  assert.equal(applyDescriptor(h0, { ...mergedNoop, steps: mergedNoop.steps.filter((s) => s.action !== 'noop') }), htmlForSlots({ 0: 'A', 1: 'z', 2: 'z' }));

  // fallback-l3 carrying baseHtml/newHtml spread via extra.
  const yHtml = htmlForSlots({ 0: 'Y', 1: 'Y', 2: 'Y' });
  const fbNext = { action: 'fallback-l3', baseHtml: h0, newHtml: yHtml };
  const mergedFb = mergeCommitDescriptors(prevPatch, fbNext, { lastCommittedHtml: h0 });
  assert.notEqual(mergedFb, fbNext, 'fallback-l3 must not supersede pending work alone');
  assert.equal(mergedFb.action, 'composed');
  assert.equal(mergedFb.steps.length, 2);
  assert.equal(mergedFb.steps[0], prevPatch);
  assert.equal(mergedFb.steps[1], fbNext);

  // Queue-level: patch then noop-with-fields flushes composed preserving A.
  const seen = [];
  const q = createCommitQueue({
    flushFn: (hostId, descriptor) => seen.push({ hostId, descriptor }),
    initialHtmlByHost: new Map([['h', h0]]),
  });
  q.enqueue('h', prevPatch);
  q.enqueue('h', noopNext);
  q.flush('h');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].descriptor.action, 'composed');
  const stepsNoopFiltered = seen[0].descriptor.steps.filter((s) => s.action !== 'noop');
  assert.equal(applyDescriptor(h0, { action: 'composed', steps: stepsNoopFiltered }), htmlForSlots({ 0: 'A', 1: 'z', 2: 'z' }));

  // Whole-state shapes still supersede: bare {oldHtml,newHtml} and bare {html with base} via keyed-reconcile already covered; undefined-action with base/new supersedes.
  const bare = { oldHtml: h0, newHtml: yHtml };
  assert.equal(mergeCommitDescriptors(prevPatch, bare, { lastCommittedHtml: h0 }), bare);
});
