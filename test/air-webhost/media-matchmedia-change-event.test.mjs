import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { createMediaTracker } from '../../src/air-webhost/media.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

function blankDoc(html = '<html><body></body></html>') {
  return buildDocumentFromHtml(html);
}

// ---------- mission sequence via createMediaTracker.update() ----------

test('m1343: (max-width: 800px) at 1000 -> 700 flips live and fires change once; 700 -> 650 stays silent', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const mql = tracker.matchMedia('(max-width: 800px)');
  assert.equal(mql.media, '(max-width: 800px)');
  assert.equal(mql.matches, false, '1000px is wider than the 800px ceiling');

  const events = [];
  mql.addEventListener('change', (event) => {
    events.push({ type: event.type, matches: event.matches, media: event.media, targetIsMql: event.target === mql });
  });

  viewport = { width: 700, height: 800, dpr: 1 };
  const changed = tracker.update();
  assert.equal(mql.matches, true, 'live matches follow the resized viewport after update()');
  assert.deepEqual(changed, [mql], 'update() reports the flipped list');
  assert.equal(events.length, 1, 'change fired exactly once');
  assert.deepEqual(events[0], {
    type: 'change',
    matches: true,
    media: '(max-width: 800px)',
    targetIsMql: true,
  }, 'event carries matches and the query as media');

  viewport = { width: 650, height: 800, dpr: 1 };
  assert.deepEqual(tracker.update(), [], 'no flip is reported');
  assert.equal(mql.matches, true, 'still <= 800px');
  assert.equal(events.length, 1, 'still matching: resize does not re-fire change');

  viewport = { width: 1000, height: 800, dpr: 1 };
  tracker.update();
  assert.equal(mql.matches, false);
  assert.equal(events.length, 2);
  assert.equal(events[1].matches, false);
  assert.equal(events[1].media, '(max-width: 800px)');
  tracker.clear();
});

test('m1343: boundary is inclusive and stays flip-only across the walk', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const mql = tracker.matchMedia('(max-width: 800px)');
  const seen = [];
  mql.addEventListener('change', (event) => seen.push(event.matches));

  const walk = [1000, 900, 801, 800, 799, 700, 650, 800, 801, 1000];
  const expected = [false, false, false, true, true, true, true, true, false, false];
  walk.forEach((width, index) => {
    viewport = { width, height: 800, dpr: 1 };
    tracker.update();
    assert.equal(mql.matches, expected[index], `width ${width}`);
  });
  assert.deepEqual(seen, [true, false], 'exactly one true-flip at 800 and one false-flip at 801');
  tracker.clear();
});

// ---------- legacy + modern listener forms ----------

test('m1343: legacy addListener fires on flips and removeListener unsubscribes it', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const mql = tracker.matchMedia('(max-width: 800px)');
  const seen = [];
  const legacy = (event) => seen.push([event.type, event.matches, event.media]);
  mql.addListener(legacy);

  viewport = { width: 700, height: 800, dpr: 1 };
  tracker.update();
  assert.deepEqual(seen, [['change', true, '(max-width: 800px)']]);

  mql.removeListener(legacy);
  viewport = { width: 1000, height: 800, dpr: 1 };
  tracker.update();
  viewport = { width: 700, height: 800, dpr: 1 };
  tracker.update();
  assert.deepEqual(seen, [['change', true, '(max-width: 800px)']], 'removed legacy listener never fires again');
  tracker.clear();
});

test('m1343: modern removeEventListener unsubscribes a modern listener', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const mql = tracker.matchMedia('(max-width: 800px)');
  const seen = [];
  const modern = (event) => seen.push(event.matches);
  mql.addEventListener('change', modern);

  viewport = { width: 700, height: 800, dpr: 1 };
  tracker.update();
  assert.deepEqual(seen, [true]);

  mql.removeEventListener('change', modern);
  viewport = { width: 1000, height: 800, dpr: 1 };
  tracker.update();
  viewport = { width: 700, height: 800, dpr: 1 };
  tracker.update();
  assert.deepEqual(seen, [true], 'removed modern listener never fires again');
  tracker.clear();
});

test('m1343: legacy and modern forms share one registry (cross-form removal)', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const mql = tracker.matchMedia('(max-width: 800px)');
  const seen = [];
  const cb = (event) => seen.push(event.matches);

  mql.addListener(cb);
  mql.removeEventListener('change', cb);
  viewport = { width: 700, height: 800, dpr: 1 };
  tracker.update();
  assert.deepEqual(seen, [], 'removeEventListener unsubscribes an addListener registration');

  mql.addEventListener('change', cb);
  viewport = { width: 1000, height: 800, dpr: 1 };
  tracker.update();
  assert.deepEqual(seen, [false], 're-registered modern listener fires on the next flip');

  mql.removeListener(cb);
  viewport = { width: 700, height: 800, dpr: 1 };
  tracker.update();
  assert.deepEqual(seen, [false], 'removeListener unsubscribes an addEventListener registration');
  tracker.clear();
});

// ---------- host integration: host.resize drives update() ----------

test('m1343: host.resize drives the 1000 -> 700 -> 650 -> 1000 sequence on window.matchMedia', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: { width: 1000, height: 800, dpr: 1 } });
  assert.equal(host.window.matchMedia, host.matchMedia);
  const mql = host.matchMedia('(max-width: 800px)');
  assert.equal(mql.matches, false);
  const events = [];
  mql.addEventListener('change', (e) => events.push([e.type, e.matches, e.media]));
  mql.onchange = (e) => events.push(['onchange', e.matches, e.media]);

  host.resize({ width: 700, height: 800, dpr: 1 });
  assert.equal(mql.matches, true);
  assert.deepEqual(events, [
    ['change', true, '(max-width: 800px)'],
    ['onchange', true, '(max-width: 800px)'],
  ]);

  host.resize({ width: 650, height: 800, dpr: 1 });
  assert.equal(mql.matches, true);
  assert.equal(events.length, 2, 'further shrink while matching stays silent');

  host.resize({ width: 1000, height: 800, dpr: 1 });
  assert.equal(mql.matches, false);
  assert.equal(events.length, 4, 'crossing back out fires listener + onchange once each');
  host.dispose();
});

// ---------- invalid / empty queries use L0 grammar recovery; hostile coercion fails closed ----------

test('m1343: invalid and empty queries do not throw and fail closed', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const bad = [
    ['banana', false],
    ['(', false],
    ['(max-width: )', false],
    ['(max-width: ???)', false],
    ['(max-width: foo)', false],
    [')', false],
    [42, false],
    [{}, false],
    ['   ', true],
  ];
  for (const [query, expected] of bad) {
    let mql;
    assert.doesNotThrow(() => { mql = tracker.matchMedia(query); }, `query ${String(query)} must not throw`);
    assert.equal(typeof mql.media, 'string');
    assert.equal(mql.matches, expected, `query ${String(query)}`);
  }

  for (const query of ['', null, undefined]) {
    let mql;
    assert.doesNotThrow(() => { mql = tracker.matchMedia(query); }, `query ${String(query)} must not throw`);
    assert.equal(mql.media, '', 'empty/null/undefined normalize to the empty query');
    assert.equal(mql.matches, true, 'empty query matches everything');
  }

  // An empty query stays matching across resizes and never fires change.
  const empty = tracker.matchMedia('');
  const seen = [];
  empty.addEventListener('change', (event) => seen.push(event.matches));
  viewport = { width: 100, height: 800, dpr: 1 };
  tracker.update();
  assert.equal(empty.matches, true);
  assert.deepEqual(seen, []);
  tracker.clear();
});

test('m1343: hostile queries whose String() throws fail closed with a typed error and cause', () => {
  const tracker = createMediaTracker({ getViewport: () => ({ width: 1000, height: 800, dpr: 1 }) });
  const hostile = { toString() { throw new Error('boom'); } };
  assert.throws(
    () => tracker.matchMedia(hostile),
    (err) => err.name === 'MediaTrackerError' && err.code === 'MEDIA_QUERY_COERCE_FAILED' && err.cause?.message === 'boom',
  );
  assert.throws(
    () => tracker.matchMedia(Object.create(null)),
    (err) => err.name === 'MediaTrackerError' && err.code === 'MEDIA_QUERY_COERCE_FAILED' && err.cause instanceof TypeError,
  );
  assert.equal(tracker.trackedCount, 0, 'failed coercion never registers a dummy MQL');

  // A query object that stringifies to a number keeps that text and fails closed.
  assert.equal(tracker.matchMedia({ toString: () => 42 }).media, '42');
  assert.equal(tracker.matchMedia({ toString: () => 42 }).matches, false);
  tracker.clear();
});

test('m1343: a throwing getViewport fails closed with MEDIA_VIEWPORT_FAILED instead of faking matches:false', () => {
  let calls = 0;
  const tracker = createMediaTracker({
    getViewport: () => {
      calls += 1;
      if (calls <= 2) throw new Error('viewport boom');
      return { width: 700, height: 800, dpr: 1 };
    },
  });
  assert.throws(
    () => tracker.matchMedia('(max-width: 800px)'),
    (err) => err.name === 'MediaTrackerError' && err.code === 'MEDIA_VIEWPORT_FAILED' && err.cause?.message === 'viewport boom',
  );
  assert.equal(tracker.trackedCount, 0);

  let viewportError = null;
  try {
    tracker.matchMedia('(max-width: 800px)');
  } catch (err) {
    viewportError = err;
  }
  assert.ok(viewportError, 'second throwing getViewport also fails closed');

  const mql = tracker.matchMedia('(max-width: 800px)');
  assert.equal(mql.matches, true);
  const seen = [];
  mql.addEventListener('change', (event) => seen.push(event.matches));

  let failUpdate = false;
  const updateTracker = createMediaTracker({
    getViewport: () => {
      if (failUpdate) throw new Error('update viewport boom');
      return { width: 1000, height: 800, dpr: 1 };
    },
  });
  const tracked = updateTracker.matchMedia('(max-width: 800px)');
  failUpdate = true;
  assert.throws(
    () => updateTracker.update(),
    (err) => err.name === 'MediaTrackerError' && err.code === 'MEDIA_VIEWPORT_FAILED' && err.cause?.message === 'update viewport boom',
  );
  assert.equal(tracked.matches, false, 'failed update never mutates matches from a fabricated viewport');
  updateTracker.clear();
  tracker.clear();
});

test('m1343: null and non-function listeners are ignored without throwing', () => {
  const tracker = createMediaTracker({ getViewport: () => ({ width: 1000, height: 800, dpr: 1 }) });
  const mql = tracker.matchMedia('(max-width: 800px)');
  assert.doesNotThrow(() => {
    mql.addListener(null);
    mql.addListener(undefined);
    mql.addEventListener('change', null);
    mql.removeListener(null);
    mql.removeEventListener('change', undefined);
  });
  tracker.clear();
});
