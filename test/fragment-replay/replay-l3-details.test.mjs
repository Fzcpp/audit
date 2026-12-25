import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import {
  DEFAULT_REPORTS_DIR,
  loadM0bReport,
  replayGameReport,
  replayEvents,
  formatReplaySummary,
} from '../../tools/fragment-replay/replay-m0b.mjs';
import { FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';

const CROWN_SVG_OPEN = '<span class="crown';
const CROWN_SVG_TAG = '<svg viewBox="0 0 24 24" aria-hidden="true">';

test('M216: clash physical-bridge-keyed L3 fallbacks are exactly the two setCrowns SVG writes with per-case reasons', () => {
  const report = loadM0bReport(path.join(DEFAULT_REPORTS_DIR, 'runtime-clash-royale.json'));
  const res = replayGameReport(report, { profiles: ['physical-bridge-keyed'] });
  assert.equal(res.primaryProfileId, 'physical-bridge-keyed');
  const p = res.primary;

  assert.equal(p.denominator.totalWrites, 364);
  assert.equal(p.buckets.l3Fallback, 2);
  assert.deepEqual(p.l3Reasons, { 'unsupported-complex-skeleton': 2 });
  assert.equal(p.invariants.domMismatchCount, 0);
  assert.equal(p.invariants.allWritesDomEquivalentToParseHtml, true);

  assert.equal(Array.isArray(p.l3EventDetails), true, 'replay exposes per-L3-event diagnostics');
  assert.equal(p.l3EventDetailsTruncated, false);
  assert.equal(p.l3EventDetails.length, p.buckets.l3Fallback);

  const [enemy, player] = p.l3EventDetails;
  assert.equal(enemy.seq, 340);
  assert.equal(player.seq, 341);
  assert.equal(enemy.topFunction, 'setCrowns');
  assert.equal(player.topFunction, 'setCrowns');
  assert.equal(enemy.selector, 'div#enemy-crowns');
  assert.equal(player.selector, 'div#player-crowns');

  for (const e of p.l3EventDetails) {
    assert.equal(e.reasonKey, 'unsupported-complex-skeleton');
    assert.deepEqual(e.reasons, ['unsupported-complex-skeleton']);
    assert.equal(e.reasonCode, FALLBACK_REASON_CODES.BRIDGE_REJECT);
    assert.equal(e.pinnedWrite, false);
    assert.equal(e.oldHtmlLength, 0, 'first write into the empty crowns container');
    assert.equal(e.htmlLength, 537);
    assert.equal(e.oldHtmlPrefix, '');
    assert.equal(e.htmlPrefix.startsWith(CROWN_SVG_OPEN), true);
    assert.equal(e.htmlPrefix.includes(CROWN_SVG_TAG), true, 'raw source keeps SVG viewBox attribute case');
    assert.equal(e.isNewElement, true);
  }

  const text = formatReplaySummary({ games: { 'clash-royale': res } });
  assert.match(text, /L3 逐例: seq=340 .*setCrowns.*div#enemy-crowns.*unsupported-complex-skeleton/);
  assert.match(text, /L3 逐例: seq=341 .*setCrowns.*div#player-crowns.*unsupported-complex-skeleton/);
});

test('M216: boxhead bridge-keyed L3 details distinguish unpinned SVG misses from circuit-pinned repeats', () => {
  const report = loadM0bReport(path.join(DEFAULT_REPORTS_DIR, 'runtime-boxhead.json'));
  const res = replayGameReport(report, { profiles: ['physical-bridge-keyed'] });
  const p = res.primary;

  assert.equal(p.buckets.l3Fallback, 14);
  assert.equal(p.l3EventDetails.length, p.buckets.l3Fallback);
  assert.equal(p.l3EventDetailsTruncated, false);
  assert.equal(p.l3EventDetails.every((e) => e.htmlPrefix.includes('<svg')), true);

  const pinned = p.l3EventDetails.filter((e) => e.pinnedWrite);
  assert.equal(pinned.length, 6, 'seq 7..12 execute while the host circuit is pinned');
  for (const e of pinned) {
    assert.equal(e.reasons.includes('circuit-open-pinned'), true);
    assert.equal(e.reasonKey.includes('circuit-open-pinned'), true);
  }
  const unpinned = p.l3EventDetails.filter((e) => !e.pinnedWrite);
  assert.equal(unpinned.length, 8);
  for (const e of unpinned) {
    assert.equal(e.reasons.some((r) => r.endsWith('-complex-skeleton')), true);
  }

  const text = formatReplaySummary({ games: { boxhead: res } });
  assert.match(text, /L3 其余 6 例见 JSON l3EventDetails/);
  assert.doesNotMatch(text, /因上限未记录/, '14 L3 events fit inside the 64-entry detail cap');
});

test('M216: l3EventDetails stays bounded for long L3 traces and reports truncation honestly', () => {
  const events = [];
  for (let i = 0; i < 70; i += 1) {
    events.push({
      index: i,
      seq: i + 1,
      traceTimeMs: i,
      instanceId: 'table-host',
      selector: 'div#t',
      topFunction: 'renderTable',
      isNewElement: i === 0,
      seedInitialHtml: '',
      html: `<table><tr><td>${i}</td></tr></table>`,
      targetTag: 'div',
    });
  }
  const res = replayEvents(events, 'physical-bridge-keyed');
  assert.equal(res.buckets.l3Fallback, 70);
  assert.equal(res.l3EventDetails.length, 64);
  assert.equal(res.l3EventDetailsTruncated, true);
  assert.equal(res.l3EventDetails[0].seq, 1);
  assert.equal(res.l3EventDetails[63].seq, 64);
  assert.equal(res.l3EventDetails[0].htmlPrefix, '<table><tr><td>0</td></tr></table>');
  assert.equal(res.l3EventDetails.some((e) => e.pinnedWrite), true, 'late events are circuit-pinned');

  const text = formatReplaySummary({
    games: {
      synthetic: {
        primary: { denominator: { totalWrites: 70 } },
        profiles: { 'physical-bridge-keyed': res },
        estimateComparison: {
          allApi: { L1Share: 0, L2Share: 0, wrappedCalls: 0 },
          innerHTMLSubset: { L1Share: 0, L2Share: 0, L3Share: 1 },
        },
        physicalReconstruction: { changedFlagAgreementRate: 1, sampleCount: 0 },
      },
    },
  });
  assert.match(text, /L3 其余 62 例（JSON 仅记录前 64 例，另有 6 例因上限未记录）/);
  assert.doesNotMatch(text, /L3 其余 62 例见 JSON l3EventDetails/, 'must not claim all remaining events are in JSON');
});

test('M216: replayEvents rejects non-string seedInitialHtml with a named TypeError and treats undefined as empty', () => {
  const l3Event = {
    index: 0,
    seq: 1,
    traceTimeMs: 0,
    instanceId: 'table-host',
    selector: 'div#t',
    topFunction: 'renderTable',
    isNewElement: true,
    html: '<table><tr><td>0</td></tr></table>',
    targetTag: 'div',
  };

  for (const bad of [123, true, null, { html: '' }]) {
    assert.throws(
      () => replayEvents([{ ...l3Event, seedInitialHtml: bad }], 'physical-bridge-keyed'),
      (err) => err instanceof TypeError
        && /seedInitialHtml must be a string, got /.test(err.message)
        && !/slice/.test(err.message),
      `seedInitialHtml=${String(bad)} must be rejected with the field name`,
    );
  }

  const res = replayEvents([{ ...l3Event, seedInitialHtml: undefined }], 'physical-bridge-keyed');
  assert.equal(res.buckets.l3Fallback, 1);
  assert.equal(res.l3EventDetails.length, 1);
  assert.equal(res.l3EventDetails[0].oldHtmlLength, 0);
  assert.equal(res.l3EventDetails[0].oldHtmlPrefix, '');
});
