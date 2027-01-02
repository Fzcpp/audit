import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createFakeScheduler } from './helpers.mjs';

function blankDoc(html = '<html><head></head><body></body></html>') {
  return buildDocumentFromHtml(html);
}

const DEFAULT_VIEWPORT = { width: 800, height: 600, dpr: 1 };

test('performance.mark/getEntriesByName work and stay bounded at 2000', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  const perf = host.window.performance;
  assert.equal(typeof perf.mark, 'function');
  assert.equal(typeof perf.measure, 'function');
  assert.equal(typeof perf.getEntriesByName, 'function');
  const marked = perf.mark('a');
  assert.equal(marked.name, 'a');
  assert.equal(marked.entryType, 'mark');
  const found = perf.getEntriesByName('a');
  assert.equal(found.length, 1);
  assert.equal(found[0].name, 'a');
  assert.equal(found[0].entryType, 'mark');
  // Bounded FIFO cache: 2500 more marks keep the total at the 2000 cap and
  // the earliest entries are evicted first.
  for (let i = 0; i < 2500; i += 1) perf.mark('flood-' + i);
  assert.equal(perf.getEntries().length, 2000);
  assert.equal(perf.getEntriesByName('a').length, 0, 'oldest mark evicted');
  assert.equal(perf.getEntriesByName('flood-2499').length, 1);
  host.dispose();
});

test('performance.measure derives duration from marks on the virtual clock', () => {
  let clockNow = 100;
  const host = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    clock: () => clockNow,
  });
  const perf = host.window.performance;
  perf.mark('start');
  clockNow = 175;
  perf.mark('end');
  const measured = perf.measure('span', 'start', 'end');
  assert.equal(measured.name, 'span');
  assert.equal(measured.entryType, 'measure');
  assert.equal(measured.startTime, 100);
  assert.equal(measured.duration, 75);
  assert.equal(perf.getEntriesByName('span', 'measure').length, 1);
  assert.equal(perf.getEntriesByName('span', 'mark').length, 0);
  const byOptions = perf.measure('span2', { start: 'start', end: 'end' });
  assert.equal(byOptions.duration, 75);
  host.dispose();
});

test('performance.measure honors numeric end with a mark start', () => {
  let clockNow = 100;
  const host = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    clock: () => clockNow,
  });
  const perf = host.window.performance;
  perf.mark('s');
  clockNow = 300;
  const mixed = perf.measure('m1', { start: 's', end: 250 });
  assert.equal(mixed.startTime, 100);
  assert.equal(mixed.duration, 150);
  assert.equal(perf.getEntriesByName('m1', 'measure')[0].duration, 150);
  const numeric = perf.measure('m2', { start: 100, end: 250 });
  assert.equal(numeric.duration, 150);
  host.dispose();
});

test('performance.mark/measure return snapshots, not live cache entries', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  const perf = host.window.performance;
  const victim = perf.mark('victim');
  victim.name = 'hacked';
  victim.startTime = 9999;
  victim.entryType = 'measure';
  const found = perf.getEntriesByName('victim');
  assert.equal(found.length, 1, 'mark cache entry survives caller mutation');
  assert.equal(found[0].name, 'victim');
  assert.equal(found[0].entryType, 'mark');
  assert.notEqual(found[0].startTime, 9999);
  assert.equal(perf.getEntriesByName('hacked').length, 0);
  const measured = perf.measure('kept', 'victim');
  measured.name = 'hacked-measure';
  measured.duration = -1;
  const storedMeasure = perf.getEntriesByName('kept', 'measure');
  assert.equal(storedMeasure.length, 1, 'measure cache entry survives caller mutation');
  assert.equal(storedMeasure[0].name, 'kept');
  assert.notEqual(storedMeasure[0].duration, -1);
  host.dispose();
});

test('performance.now remains virtual-clock aligned alongside marks', () => {
  const scheduler = createFakeScheduler(500);
  const host = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    scheduler,
  });
  const perf = host.window.performance;
  assert.equal(perf.now(), 500);
  const entry = perf.mark('tick');
  assert.equal(entry.startTime, 500);
  scheduler.advance(25);
  assert.equal(perf.now(), 525);
  assert.equal(perf.mark('tick2').startTime, 525);
  host.dispose();
});

test('performance APIs fail closed with TypeError on hostile inputs', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  try {
    const perf = host.window.performance;
    const hostile = Object.create(null);
    Object.defineProperty(hostile, 'toString', {
      get() { throw new Error('hostile toString getter'); },
    });
    assert.throws(() => perf.mark(hostile), /hostile toString getter/);
    assert.throws(() => perf.measure(hostile), /hostile toString getter/);
    assert.throws(() => perf.measure('m', { get end() { throw new Error('end getter boom'); } }), /end getter boom/);
    assert.throws(() => perf.measure('m', { get start() { throw new Error('start getter boom'); } }), /start getter boom/);
    assert.throws(() => perf.getEntriesByName(hostile), /hostile toString getter/);
    assert.throws(() => perf.mark(), TypeError);
    assert.throws(() => perf.measure(), TypeError);
    assert.throws(() => perf.getEntriesByName({ toString() { throw new Error('x'); } }), /x/);
    assert.deepEqual(perf.getEntries(), [], 'hostile inputs never record fabricated entries');
  } finally {
    host.dispose();
  }
});
