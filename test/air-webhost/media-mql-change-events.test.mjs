import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { createMediaTracker } from '../../src/air-webhost/media.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

function blankDoc(html = '<html><body></body></html>') {
  return buildDocumentFromHtml(html);
}

// ---------- width boundary: fires once on flip, silent while still matching ----------

test('m1029: (max-width: 980px) fires exactly one change on 1000 -> 900, silent on 900 -> 800', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const mql = tracker.matchMedia('(max-width: 980px)');
  assert.equal(mql.media, '(max-width: 980px)');
  assert.equal(mql.matches, false, '1000px is wider than the 980px ceiling');

  const events = [];
  mql.addEventListener('change', (event) => {
    events.push({ type: event.type, matches: event.matches, media: event.media });
  });

  viewport = { width: 900, height: 800, dpr: 1 };
  tracker.update();
  assert.equal(mql.matches, true, '900px crosses the boundary');
  assert.deepEqual(events, [{ type: 'change', matches: true, media: '(max-width: 980px)' }]);

  viewport = { width: 800, height: 800, dpr: 1 };
  tracker.update();
  assert.equal(mql.matches, true);
  assert.equal(events.length, 1, 'still matching: a further resize must not re-fire change');

  viewport = { width: 1200, height: 800, dpr: 1 };
  tracker.update();
  assert.equal(mql.matches, false);
  assert.deepEqual(events, [
    { type: 'change', matches: true, media: '(max-width: 980px)' },
    { type: 'change', matches: false, media: '(max-width: 980px)' },
  ], 'crossing back out flips and fires a second change');

  viewport = { width: 1300, height: 800, dpr: 1 };
  tracker.update();
  assert.equal(events.length, 2, 'still non-matching: silent again');
  tracker.clear();
});

test('m1029: boundary stays flip-only across a long resize walk', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const mql = tracker.matchMedia('(max-width: 980px)');
  const seen = [];
  mql.addEventListener('change', (event) => seen.push(event.matches));

  const walk = [1000, 990, 981, 980, 979, 900, 500, 979, 980, 981, 1200];
  const expectedMatches = [false, false, false, true, true, true, true, true, true, false, false];
  walk.forEach((width, index) => {
    viewport = { width, height: 800, dpr: 1 };
    tracker.update();
    assert.equal(mql.matches, expectedMatches[index], `width ${width}`);
  });
  // 980 is inclusive (max-width): exactly one true-flip at 980 and one false-flip at 981.
  assert.deepEqual(seen, [true, false]);
  tracker.clear();
});

test('m1029: height and min-width queries flip only at their own thresholds', () => {
  let viewport = { width: 1000, height: 500, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const tall = tracker.matchMedia('(min-height: 600px)');
  const wide = tracker.matchMedia('(min-width: 1100px)');
  assert.equal(tall.matches, false);
  assert.equal(wide.matches, false);
  const tallEvents = [];
  const wideEvents = [];
  tall.addEventListener('change', (e) => tallEvents.push(e.matches));
  wide.addEventListener('change', (e) => wideEvents.push(e.matches));

  viewport = { width: 1000, height: 650, dpr: 1 }; tracker.update();
  viewport = { width: 1000, height: 700, dpr: 1 }; tracker.update();
  viewport = { width: 1000, height: 400, dpr: 1 }; tracker.update();
  assert.deepEqual(tallEvents, [true, false]);
  assert.deepEqual(wideEvents, [], 'width never crossed 1100px');

  viewport = { width: 1150, height: 400, dpr: 1 }; tracker.update();
  viewport = { width: 1200, height: 400, dpr: 1 }; tracker.update();
  assert.deepEqual(wideEvents, [true]);
  assert.deepEqual(tallEvents, [true, false], 'height-driven list untouched by width moves');
  tracker.clear();
});

// ---------- motion / hover capability flips share the same dispatch ----------

test('m1029: prefers-reduced-motion and hover flips fire through resize()-driven updates', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const motion = tracker.matchMedia('(prefers-reduced-motion: reduce)');
  const hoverable = tracker.matchMedia('(hover: hover)');
  assert.equal(motion.matches, false);
  assert.equal(hoverable.matches, true);
  const events = [];
  motion.addEventListener('change', (e) => events.push(['motion', e.matches, e.media]));
  hoverable.addEventListener('change', (e) => events.push(['hover', e.matches, e.media]));

  viewport = { width: 1000, height: 800, dpr: 1, prefersReducedMotion: true, hover: 'none' };
  tracker.update();
  assert.deepEqual(events, [
    ['motion', true, '(prefers-reduced-motion: reduce)'],
    ['hover', false, '(hover: hover)'],
  ]);
  assert.equal(motion.matches, true);
  assert.equal(hoverable.matches, false);

  // Same capability values again: the update re-evaluates but nothing flips.
  tracker.update();
  assert.equal(events.length, 2, 'unchanged capabilities stay silent');

  viewport = { width: 1000, height: 800, dpr: 1, prefersReducedMotion: false, hover: 'hover' };
  tracker.update();
  assert.deepEqual(events.slice(2), [
    ['motion', false, '(prefers-reduced-motion: reduce)'],
    ['hover', true, '(hover: hover)'],
  ]);
  tracker.clear();
});

// ---------- legacy addListener / removeListener ----------

test('m1029: legacy addListener fires on flips, registers a duplicate callback once, and removes cleanly', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const mql = tracker.matchMedia('(max-width: 980px)');
  const seen = [];
  const legacy = (event) => seen.push([event.type, event.matches, event.media]);
  mql.addListener(legacy);
  mql.addListener(legacy);

  viewport = { width: 900, height: 800, dpr: 1 };
  tracker.update();
  assert.deepEqual(seen, [['change', true, '(max-width: 980px)']],
    'double addListener of the same callback delivers exactly one call');

  mql.removeListener(legacy);
  viewport = { width: 1200, height: 800, dpr: 1 };
  tracker.update();
  assert.deepEqual(seen, [['change', true, '(max-width: 980px)']], 'removed legacy listener stays silent');
  tracker.clear();
});

test('m1029: modern and legacy forms share one registry (cross-form removal works)', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const mql = tracker.matchMedia('(max-width: 980px)');
  const seen = [];
  const cb = (event) => seen.push(event.matches);
  mql.addListener(cb);
  mql.removeEventListener('change', cb);

  viewport = { width: 900, height: 800, dpr: 1 };
  tracker.update();
  assert.deepEqual(seen, [], 'removeEventListener unsubscribes an addListener registration');

  mql.addEventListener('change', cb);
  viewport = { width: 1200, height: 800, dpr: 1 };
  tracker.update();
  assert.deepEqual(seen, [false], 're-registered modern listener fires on the next flip');

  mql.removeListener(cb);
  viewport = { width: 900, height: 800, dpr: 1 };
  tracker.update();
  assert.deepEqual(seen, [false], 'removeListener unsubscribes an addEventListener registration');
  tracker.clear();
});

// ---------- onchange property ----------

test('m1029: onchange fires after listeners with the same event object, and null unsubscribes it', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const mql = tracker.matchMedia('(max-width: 980px)');
  assert.equal(mql.onchange, null, 'onchange starts unset');

  const order = [];
  let listenerEvent = null;
  let onchangeEvent = null;
  let onchangeThis = null;
  mql.addEventListener('change', (event) => { order.push('listener'); listenerEvent = event; });
  mql.onchange = function (event) { order.push('onchange'); onchangeEvent = event; onchangeThis = this; };

  viewport = { width: 900, height: 800, dpr: 1 };
  tracker.update();
  assert.deepEqual(order, ['listener', 'onchange']);
  assert.equal(onchangeEvent, listenerEvent, 'onchange receives the identical event object');
  assert.equal(onchangeThis, mql, 'onchange runs with the MQL as this');
  assert.equal(onchangeEvent.type, 'change');
  assert.equal(onchangeEvent.matches, true);
  assert.equal(onchangeEvent.media, '(max-width: 980px)');

  mql.onchange = null;
  const before = order.length;
  viewport = { width: 1200, height: 800, dpr: 1 };
  tracker.update();
  assert.deepEqual(order.slice(before), ['listener'], 'cleared onchange no longer runs');
  tracker.clear();
});

// ---------- comma-separated alternatives: combined OR, flip-only ----------

test('m1029: comma list "(max-width: 980px), (orientation: portrait)" is OR and fires only when the combined result flips', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const query = '(max-width: 980px), (orientation: portrait)';
  const mql = tracker.matchMedia(query);
  assert.equal(mql.media, query, 'media echoes the full comma list verbatim');
  assert.equal(mql.matches, false, '1000x800: too wide and landscape');

  const events = [];
  mql.addEventListener('change', (e) => events.push([e.matches, e.media]));

  // Width alternative turns true; orientation stays landscape.
  viewport = { width: 900, height: 800, dpr: 1 }; tracker.update();
  assert.equal(mql.matches, true);
  assert.deepEqual(events, [[true, query]]);

  // Handoff: width alternative off, portrait alternative on — combined never
  // leaves true, so no event may fire across the handoff.
  viewport = { width: 1100, height: 1200, dpr: 1 }; tracker.update();
  assert.equal(mql.matches, true, 'portrait carries the combined result');
  assert.equal(events.length, 1, 'alternative handoff without a combined flip stays silent');

  // Both alternatives off.
  viewport = { width: 1100, height: 800, dpr: 1 }; tracker.update();
  assert.equal(mql.matches, false);
  assert.deepEqual(events, [[true, query], [false, query]]);

  // Still both off after another landscape resize: silent.
  viewport = { width: 1200, height: 700, dpr: 1 }; tracker.update();
  assert.equal(events.length, 2);

  // Width alternative back on.
  viewport = { width: 500, height: 400, dpr: 1 }; tracker.update();
  assert.equal(mql.matches, true);
  assert.deepEqual(events, [[true, query], [false, query], [true, query]]);
  tracker.clear();
});

test('m1029: comma list also fires when only the portrait alternative flips', () => {
  let viewport = { width: 1100, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const mql = tracker.matchMedia('(max-width: 980px), (orientation: portrait)');
  assert.equal(mql.matches, false, '1100x800: wide and landscape');
  const seen = [];
  mql.addEventListener('change', (e) => seen.push(e.matches));

  viewport = { width: 1100, height: 1200, dpr: 1 }; tracker.update();
  assert.deepEqual(seen, [true], 'rotating to portrait flips the combined result');

  viewport = { width: 1100, height: 1300, dpr: 1 }; tracker.update();
  assert.equal(seen.length, 1, 'deeper portrait stays silent');

  viewport = { width: 1100, height: 800, dpr: 1 }; tracker.update();
  assert.deepEqual(seen, [true, false]);
  tracker.clear();
});

// ---------- host integration: host.resize and window.matchMedia ----------

test('m1029: host.resize drives the (max-width: 980px) sequence and window.matchMedia is the same function', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: { width: 1000, height: 800, dpr: 1 } });
  assert.equal(host.window.matchMedia, host.matchMedia);
  const mql = host.matchMedia('(max-width: 980px)');
  assert.equal(mql.matches, false);
  const events = [];
  mql.addEventListener('change', (e) => events.push(['listener', e.matches, e.media, e.type]));
  mql.onchange = (e) => events.push(['onchange', e.matches, e.media, e.type]);

  host.resize({ width: 900, height: 800, dpr: 1 });
  assert.equal(mql.matches, true);
  assert.deepEqual(events, [
    ['listener', true, '(max-width: 980px)', 'change'],
    ['onchange', true, '(max-width: 980px)', 'change'],
  ]);

  host.resize({ width: 800, height: 800, dpr: 1 });
  assert.equal(events.length, 2, 'further shrink while matching stays silent through the host path');

  host.resize({ width: 1200, height: 800, dpr: 1 });
  assert.equal(events.length, 4, 'crossing back out fires listener + onchange once each');
  host.dispose();
});

// ---------- dispatch hygiene: once, errors, identity, manual dispatch ----------

test('m1029: { once: true } change listeners run for one flip only', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const mql = tracker.matchMedia('(max-width: 980px)');
  const seen = [];
  mql.addEventListener('change', (e) => seen.push(e.matches), { once: true });

  viewport = { width: 900, height: 800, dpr: 1 }; tracker.update();
  viewport = { width: 1200, height: 800, dpr: 1 }; tracker.update();
  assert.deepEqual(seen, [true]);
  tracker.clear();
});

test('m1029: a throwing change listener fails closed with typed cause and stops onchange delivery', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const mql = tracker.matchMedia('(max-width: 980px)');
  const log = [];
  mql.addEventListener('change', () => { throw new Error('listener boom'); });
  mql.onchange = (e) => log.push(['onchange', e.matches]);

  viewport = { width: 900, height: 800, dpr: 1 };
  assert.throws(
    () => tracker.update(),
    (err) => err.name === 'MediaTrackerError' && err.code === 'MEDIA_DISPATCH_FAILED' && err.cause?.message === 'listener boom',
  );
  assert.deepEqual(log, [], 'onchange never runs as a fallback after a listener failure');
  assert.throws(
    () => mql.dispatchEvent({ type: 'change', defaultPrevented: false }),
    (err) => err.name === 'MediaTrackerError' && err.code === 'MEDIA_DISPATCH_FAILED' && err.cause?.message === 'listener boom',
  );
  tracker.clear();
});

test('m1029: a throwing onchange fails closed with MEDIA_ONCHANGE_FAILED and never routes to onHandlerError fallback', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const routed = [];
  const tracker = createMediaTracker({
    getViewport: () => viewport,
    onHandlerError: (err, mql) => routed.push([err.message, mql.media]),
  });
  const mql = tracker.matchMedia('(max-width: 980px)');
  mql.onchange = () => { throw new Error('onchange boom'); };

  viewport = { width: 900, height: 800, dpr: 1 };
  assert.throws(
    () => tracker.update(),
    (err) => err.name === 'MediaTrackerError' && err.code === 'MEDIA_ONCHANGE_FAILED' && err.cause?.message === 'onchange boom',
  );
  assert.throws(
    () => mql.dispatchEvent({ type: 'change', defaultPrevented: false }),
    (err) => err.name === 'MediaTrackerError' && err.code === 'MEDIA_ONCHANGE_FAILED' && err.cause?.message === 'onchange boom',
  );
  assert.deepEqual(routed, [], 'onHandlerError is not a swallow/fallback path');
  tracker.clear();
});

test('m1029: change listeners run with the MQL as this and event.target', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const mql = tracker.matchMedia('(max-width: 980px)');
  const seen = [];
  mql.addEventListener('change', function (event) {
    seen.push({ thisIsMql: this === mql, targetIsMql: event.target === mql, matches: event.matches });
  });

  viewport = { width: 900, height: 800, dpr: 1 };
  tracker.update();
  assert.deepEqual(seen, [{ thisIsMql: true, targetIsMql: true, matches: true }]);
  tracker.clear();
});

test('m1029: manual dispatchEvent("change") reaches listeners and onchange under the same contract', () => {
  const tracker = createMediaTracker({ getViewport: () => ({ width: 1000, height: 800, dpr: 1 }) });
  const mql = tracker.matchMedia('(max-width: 980px)');
  const log = [];
  mql.addEventListener('change', (e) => log.push(['listener', e.type, e.target === mql]));
  mql.onchange = (e) => log.push(['onchange', e.type, e.target === mql]);

  const manual = { type: 'change', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  assert.equal(mql.dispatchEvent(manual), true, 'dispatchEvent returns !defaultPrevented');
  assert.deepEqual(log, [['listener', 'change', true], ['onchange', 'change', true]]);

  manual.defaultPrevented = true;
  assert.equal(mql.dispatchEvent(manual), false);
  assert.throws(() => mql.dispatchEvent(null), TypeError);
  assert.throws(() => mql.dispatchEvent({ type: '' }), TypeError);
  tracker.clear();
});
