import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { createMediaTracker } from '../../src/air-webhost/media.mjs';
import { createResizeObserverService } from '../../src/air-webhost/resize-observer.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const BASE_VIEWPORT = { width: 800, height: 600, dpr: 1 };

function blankDoc(html = '<html><body></body></html>') {
  return buildDocumentFromHtml(html);
}

async function flushMicrotasks(count = 4) {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

// ---------- media features: pointer / hover ----------

test('m857: (pointer: coarse) / (pointer: fine) evaluate from the host pointer field (crossy-road boot shape)', () => {
  const coarse = createAirWebHost({
    doc: blankDoc(),
    viewport: { ...BASE_VIEWPORT, pointer: 'coarse', hover: 'none' },
  });
  assert.equal(coarse.matchMedia('(pointer: coarse)').matches, true);
  assert.equal(coarse.matchMedia('(pointer: fine)').matches, false);
  assert.equal(coarse.matchMedia('(pointer)').matches, true);
  assert.equal(coarse.matchMedia('(any-pointer: coarse)').matches, true);
  assert.equal(coarse.matchMedia('(hover: hover)').matches, false);
  assert.equal(coarse.matchMedia('(hover: none)').matches, true);
  assert.equal(coarse.matchMedia('(hover)').matches, false);
  assert.equal(coarse.matchMedia('(any-hover: hover)').matches, false);
  coarse.dispose();

  const fine = createAirWebHost({ doc: blankDoc(), viewport: { ...BASE_VIEWPORT } });
  assert.equal(fine.matchMedia('(pointer: coarse)').matches, false, 'default pointer is fine, not coarse');
  assert.equal(fine.matchMedia('(pointer: fine)').matches, true);
  assert.equal(fine.matchMedia('(hover: hover)').matches, true, 'default hover capability is hover');
  assert.equal(fine.matchMedia('(hover: none)').matches, false);
  assert.equal(fine.matchMedia('(pointer)').matches, true);
  assert.equal(fine.matchMedia('(hover)').matches, true);
  fine.dispose();

  const none = createAirWebHost({
    doc: blankDoc(),
    viewport: { ...BASE_VIEWPORT, pointer: 'none', hover: 'none' },
  });
  assert.equal(none.matchMedia('(pointer)').matches, false, 'bare (pointer) is false for a pointerless device');
  assert.equal(none.matchMedia('(any-pointer)').matches, false);
  assert.equal(none.matchMedia('(pointer: none)').matches, true);
  none.dispose();
});

test('m857: pointerCoarse boolean and anyPointer/anyHover overrides feed (pointer: …) / (any-…: …)', () => {
  const host = createAirWebHost({
    doc: blankDoc(),
    viewport: { ...BASE_VIEWPORT, pointerCoarse: true, anyPointer: 'fine', anyHover: 'hover', hover: 'none' },
  });
  assert.equal(host.matchMedia('(pointer: coarse)').matches, true, 'pointerCoarse:true reads as coarse');
  assert.equal(host.matchMedia('(any-pointer: fine)').matches, true, 'explicit anyPointer wins over the primary pointer');
  assert.equal(host.matchMedia('(any-pointer: coarse)').matches, false);
  assert.equal(host.matchMedia('(any-hover: hover)').matches, true, 'explicit anyHover wins over the primary hover');
  assert.equal(host.matchMedia('(hover: none)').matches, true);
  host.dispose();
});

// ---------- media features: aspect-ratio / orientation ----------

test('m857: (aspect-ratio: …) and (orientation: …) evaluate from the live viewport size', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: { width: 800, height: 600, dpr: 1 } });
  assert.equal(host.matchMedia('(aspect-ratio: 4/3)').matches, true);
  assert.equal(host.matchMedia('(aspect-ratio: 16/9)').matches, false);
  assert.equal(host.matchMedia('(min-aspect-ratio: 1/1)').matches, true);
  assert.equal(host.matchMedia('(max-aspect-ratio: 1/1)').matches, false);
  assert.equal(host.matchMedia('(aspect-ratio)').matches, true);
  assert.equal(host.matchMedia('(orientation: landscape)').matches, true);
  assert.equal(host.matchMedia('(orientation: portrait)').matches, false);
  host.dispose();

  const portrait = createAirWebHost({ doc: blankDoc(), viewport: { width: 390, height: 844, dpr: 3 } });
  assert.equal(portrait.matchMedia('(aspect-ratio: 390/844)').matches, true);
  assert.equal(portrait.matchMedia('(min-aspect-ratio: 1/2)').matches, false, '390/844 < 1/2');
  assert.equal(portrait.matchMedia('(orientation: portrait)').matches, true);
  assert.equal(portrait.matchMedia('(orientation: landscape)').matches, false);
  portrait.dispose();

  const square = createAirWebHost({ doc: blankDoc(), viewport: { width: 600, height: 600, dpr: 1 } });
  assert.equal(square.matchMedia('(orientation: landscape)').matches, true, 'square counts as landscape (width >= height)');
  assert.equal(square.matchMedia('(orientation: portrait)').matches, false);
  square.dispose();
});

// ---------- media features: prefers-reduced-motion / color-scheme / resolution ----------

test('m857: (prefers-reduced-motion: …) evaluates from the host motion preference (fruit-ninja / crossy-road boot shape)', () => {
  const calm = createAirWebHost({
    doc: blankDoc(),
    viewport: { ...BASE_VIEWPORT, prefersReducedMotion: true },
  });
  assert.equal(calm.matchMedia('(prefers-reduced-motion: reduce)').matches, true);
  assert.equal(calm.matchMedia('(prefers-reduced-motion: no-preference)').matches, false);
  assert.equal(calm.matchMedia('(prefers-reduced-motion)').matches, true);
  calm.dispose();

  const keyword = createAirWebHost({
    doc: blankDoc(),
    viewport: { ...BASE_VIEWPORT, 'prefers-reduced-motion': 'reduce' },
  });
  assert.equal(keyword.matchMedia('(prefers-reduced-motion: reduce)').matches, true, 'kebab spelling + keyword value accepted');
  keyword.dispose();

  const busy = createAirWebHost({ doc: blankDoc(), viewport: { ...BASE_VIEWPORT } });
  assert.equal(busy.matchMedia('(prefers-reduced-motion: reduce)').matches, false, 'default is no-preference');
  assert.equal(busy.matchMedia('(prefers-reduced-motion: no-preference)').matches, true);
  assert.equal(busy.matchMedia('(prefers-reduced-motion)').matches, false);
  busy.dispose();
});

test('m857: (prefers-color-scheme: …) and (min-resolution: …) evaluate from host fields', () => {
  const dark = createAirWebHost({
    doc: blankDoc(),
    viewport: { width: 800, height: 600, dpr: 2, colorScheme: 'dark' },
  });
  assert.equal(dark.matchMedia('(prefers-color-scheme: dark)').matches, true);
  assert.equal(dark.matchMedia('(prefers-color-scheme: light)').matches, false);
  assert.equal(dark.matchMedia('(min-resolution: 2dppx)').matches, true);
  assert.equal(dark.matchMedia('(resolution: 2dppx)').matches, true);
  assert.equal(dark.matchMedia('(max-resolution: 1dppx)').matches, false);
  dark.dispose();

  const light = createAirWebHost({ doc: blankDoc(), viewport: { ...BASE_VIEWPORT } });
  assert.equal(light.matchMedia('(prefers-color-scheme: light)').matches, true, 'default scheme is light');
  assert.equal(light.matchMedia('(prefers-color-scheme: dark)').matches, false);
  assert.equal(light.matchMedia('(min-resolution: 2dppx)').matches, false, 'default dpr is 1');
  assert.equal(light.matchMedia('(min-resolution: 1dppx)').matches, true);
  light.dispose();
});

// ---------- media types / modifiers / units ----------

test('m857: media types, not/only modifiers and non-px lengths follow the evaluator, not fail-closed', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: { ...BASE_VIEWPORT } });
  assert.equal(host.matchMedia('screen').matches, true);
  assert.equal(host.matchMedia('all').matches, true);
  assert.equal(host.matchMedia('').matches, true);
  assert.equal(host.matchMedia('print').matches, false);
  assert.equal(host.matchMedia('tv').matches, false, 'unknown media type never matches');
  assert.equal(host.matchMedia('not screen').matches, false);
  assert.equal(host.matchMedia('not print').matches, true);
  assert.equal(host.matchMedia('only screen').matches, true);
  assert.equal(host.matchMedia('only print').matches, false);
  assert.equal(host.matchMedia('screen and (min-width: 700px)').matches, true);
  assert.equal(host.matchMedia('(min-width: 44em)').matches, true, 'em resolves against the 16px root font size');
  assert.equal(host.matchMedia('(max-width: 500px), screen and (min-width: 750px)').matches, true);
  assert.equal(host.matchMedia('(color: 8)').matches, false, 'unknown features still fail closed');
  host.dispose();
});

// ---------- change notification on non-size field flips ----------

test('m857: resize() flips (prefers-reduced-motion) lists and fires change + onchange (fruit-ninja listener shape)', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: { ...BASE_VIEWPORT } });
  const motion = host.matchMedia('(prefers-reduced-motion: reduce)');
  assert.equal(motion.matches, false);
  const seen = [];
  motion.addEventListener('change', (event) => seen.push(['listener', event.matches, event.media]));
  motion.onchange = (event) => seen.push(['onchange', event.matches, event.media]);

  host.resize({ width: 800, height: 600, dpr: 1, prefersReducedMotion: true });
  assert.equal(motion.matches, true);
  assert.deepEqual(seen, [
    ['listener', true, '(prefers-reduced-motion: reduce)'],
    ['onchange', true, '(prefers-reduced-motion: reduce)'],
  ]);

  host.resize({ width: 800, height: 600, dpr: 1, prefersReducedMotion: true });
  assert.equal(seen.length, 2, 'unchanged motion preference stays silent');

  host.dispose();
});

test('m857: resize() flips pointer/hover/aspect lists when capability or size fields change', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: { width: 800, height: 600, dpr: 1 } });
  const coarse = host.matchMedia('(pointer: coarse)');
  const hoverable = host.matchMedia('(hover: hover)');
  const ratio = host.matchMedia('(aspect-ratio: 4/3)');
  const landscape = host.matchMedia('(orientation: landscape)');
  const events = [];
  coarse.addEventListener('change', (e) => events.push(['pointer', e.matches]));
  hoverable.addEventListener('change', (e) => events.push(['hover', e.matches]));
  ratio.addEventListener('change', (e) => events.push(['ratio', e.matches]));
  landscape.addEventListener('change', (e) => events.push(['orientation', e.matches]));

  host.resize({ width: 800, height: 600, dpr: 1, pointer: 'coarse', hover: 'none' });
  assert.deepEqual(events, [['pointer', true], ['hover', false]]);

  events.length = 0;
  host.resize({ width: 600, height: 800, dpr: 1, pointer: 'coarse', hover: 'none' });
  assert.deepEqual(events, [['ratio', false], ['orientation', false]]);

  host.dispose();
});

// ---------- tracker surface: legacy listener aliases + dispatchEvent contract ----------

test('m857: createMediaTracker legacy addListener/removeListener alias change listeners; dispatchEvent validates input', () => {
  let viewport = { width: 800, height: 600, dpr: 1, prefersReducedMotion: false };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const mql = tracker.matchMedia('(prefers-reduced-motion: reduce)');
  assert.equal(mql.matches, false);
  assert.equal(tracker.trackedCount, 1);

  const legacySeen = [];
  const legacyListener = (event) => legacySeen.push(event.matches);
  mql.addListener(legacyListener);
  const modernSeen = [];
  const modernListener = (event) => modernSeen.push(event.matches);
  mql.addEventListener('change', modernListener);

  viewport = { width: 800, height: 600, dpr: 1, prefersReducedMotion: true };
  tracker.update();
  assert.deepEqual(legacySeen, [true], 'legacy addListener receives change events');
  assert.deepEqual(modernSeen, [true]);

  mql.removeListener(legacyListener);
  mql.removeEventListener('change', modernListener);
  viewport = { width: 800, height: 600, dpr: 1, prefersReducedMotion: false };
  tracker.update();
  assert.deepEqual(legacySeen, [true], 'removed legacy listener stays silent');
  assert.deepEqual(modernSeen, [true], 'removed modern listener stays silent');

  assert.throws(() => mql.dispatchEvent(null), TypeError);
  assert.throws(() => mql.dispatchEvent({}), TypeError);
  assert.throws(() => mql.dispatchEvent({ type: '' }), TypeError);
  const manual = { type: 'change', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  assert.equal(mql.dispatchEvent(manual), true, 'dispatchEvent returns !defaultPrevented');
  manual.defaultPrevented = true;
  assert.equal(mql.dispatchEvent(manual), false);

  tracker.clear();
  assert.equal(tracker.trackedCount, 0);
});

test('m857: createMediaTracker defaults a bare getViewport to the evaluator defaults (fine pointer / hover / no-preference)', () => {
  const tracker = createMediaTracker({});
  assert.equal(tracker.matchMedia('(pointer: fine)').matches, true);
  assert.equal(tracker.matchMedia('(hover: hover)').matches, true);
  assert.equal(tracker.matchMedia('(prefers-reduced-motion: no-preference)').matches, true);
  assert.equal(tracker.matchMedia('(orientation: landscape)').matches, true, '0x0 derives landscape (width >= height)');
  tracker.clear();
});

// ---------- nested viewport form ----------

test('m857: nested { viewport: { … } } fields feed the media evaluation', () => {
  const host = createAirWebHost({
    doc: blankDoc(),
    viewport: {
      viewport: {
        pointer: 'coarse',
        hover: 'none',
        prefersReducedMotion: 'reduce',
        colorScheme: 'dark',
      },
    },
  });
  assert.equal(host.matchMedia('(pointer: coarse)').matches, true);
  assert.equal(host.matchMedia('(hover: none)').matches, true);
  assert.equal(host.matchMedia('(prefers-reduced-motion: reduce)').matches, true);
  assert.equal(host.matchMedia('(prefers-color-scheme: dark)').matches, true);
  host.dispose();
});

// ---------- globals: screen / visualViewport follow the live viewport ----------

test('m857: window.screen reports the live viewport and tracks resize()', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: { width: 800, height: 600, dpr: 2 } });
  const win = host.window;
  assert.equal(win.screen, host.screen);
  assert.equal(win.screen.width, 800);
  assert.equal(win.screen.height, 600);
  assert.equal(win.screen.availWidth, 800);
  assert.equal(win.screen.availHeight, 600);
  assert.equal(win.screen.devicePixelRatio, 2);
  assert.equal(win.screen.colorDepth, 24);

  host.resize({ width: 390, height: 844, dpr: 3 });
  assert.equal(win.screen.width, 390);
  assert.equal(win.screen.height, 844);
  assert.equal(win.screen.devicePixelRatio, 3);
  host.dispose();
});

test('m857: window.visualViewport mirrors innerWidth/innerHeight, scales by DPR and fires resize', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: { width: 800, height: 600, dpr: 2 } });
  const win = host.window;
  const vv = win.visualViewport;
  assert.equal(vv, host.visualViewport);
  assert.equal(vv.width, 800);
  assert.equal(vv.height, 600);
  assert.equal(vv.scale, 0.5, 'scale is 1 / devicePixelRatio');
  assert.equal(vv.offsetLeft, 0);
  assert.equal(vv.offsetTop, 0);
  assert.equal(vv.pageLeft, 0);
  assert.equal(vv.pageTop, 0);

  const seen = [];
  vv.addEventListener('resize', (event) => seen.push(['resize', event.target === vv, vv.width, vv.height]));
  host.resize({ width: 390, height: 844, dpr: 3 });
  assert.equal(vv.width, 390);
  assert.equal(vv.height, 844);
  assert.equal(vv.scale, 1 / 3);
  assert.deepEqual(seen, [['resize', true, 390, 844]]);

  host.resize({ width: 390, height: 844, dpr: 3 });
  assert.equal(seen.length, 1, 'unchanged size stays silent');
  host.dispose();
});

// ---------- ResizeObserver takeRecords edge ----------

test('m857: virtual ResizeObserver exposes takeRecords() returning an empty array (no queued entries)', async () => {
  const service = createResizeObserverService({});
  const target = {
    nodeType: 1,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
  };
  const seen = [];
  const ro = new service.ResizeObserver((entries) => seen.push(entries.length));
  assert.equal(typeof ro.takeRecords, 'function');
  assert.deepEqual(ro.takeRecords(), [], 'nothing observes yet: empty records');
  ro.observe(target);
  assert.deepEqual(ro.takeRecords(), [], 'virtual delivery is immediate: no pending records after observe');
  await flushMicrotasks();
  assert.deepEqual(seen, [1], 'initial entry still delivered via the callback');
  assert.deepEqual(ro.takeRecords(), [], 'still empty after delivery');
  ro.disconnect();
  assert.deepEqual(ro.takeRecords(), [], 'takeRecords stays safe after disconnect');
  service.dispose();
});
