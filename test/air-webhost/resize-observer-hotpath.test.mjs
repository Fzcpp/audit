import test from 'node:test';
import assert from 'node:assert/strict';

import { createResizeObserverService } from '../../src/air-webhost/resize-observer.mjs';

function makeTarget(rect) {
  const target = {
    rect: { left: 0, top: 0, width: 0, height: 0, ...rect },
    rectCalls: 0,
    getBoundingClientRect() {
      target.rectCalls += 1;
      return { ...target.rect };
    },
  };
  return target;
}

function makeInsetTarget(rect, paddings) {
  const target = {
    rect: { left: 0, top: 0, width: 0, height: 0, ...rect },
    padding: paddings,
    getBoundingClientRect() {
      return { ...target.rect };
    },
    ownerDocument: {
      defaultView: {
        getComputedStyle() {
          return {
            getPropertyValue(name) {
              if (name === 'padding-left' || name === 'padding-right'
                || name === 'padding-top' || name === 'padding-bottom') {
                return `${target.padding}px`;
              }
              return '0px';
            },
          };
        },
      },
    },
  };
  return target;
}

function makeService(extra = {}) {
  const queue = [];
  const service = createResizeObserverService({
    scheduleMicrotask: (fn) => { queue.push(fn); },
    ...extra,
  });
  const drain = () => {
    while (queue.length > 0) {
      const fn = queue.shift();
      fn();
    }
  };
  return { service, queue, drain };
}

test('changed targets are measured once per checkSizes (single-measure hotpath)', () => {
  const { service, drain } = makeService();
  const deliveries = [];
  const ro = new service.ResizeObserver((entries, observer) => {
    deliveries.push({ entries, observer });
  });
  const a = makeTarget({ width: 100, height: 40 });
  const b = makeTarget({ width: 50, height: 20 });
  ro.observe(a);
  ro.observe(b);
  drain();
  assert.equal(deliveries.length, 2, 'initial entry per observed target');
  deliveries.length = 0;

  a.rect.width = 150;
  a.rectCalls = 0;
  service.checkSizes();
  assert.equal(a.rectCalls, 1, 'changed target measured exactly once');
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].observer, ro);
  assert.equal(deliveries[0].entries.length, 1);
  assert.equal(deliveries[0].entries[0].contentRect.width, 150);

  a.rect.width = 70;
  b.rect.height = 30;
  a.rectCalls = 0;
  b.rectCalls = 0;
  deliveries.length = 0;
  service.checkSizes();
  assert.equal(a.rectCalls, 1, 'a measured once');
  assert.equal(b.rectCalls, 1, 'b measured once');
  assert.equal(deliveries.length, 1);
  const entries = deliveries[0].entries;
  assert.deepEqual(entries.map((entry) => entry.target), [a, b], 'observe order kept');
  assert.equal(entries[0].contentRect.width, 70);
  assert.equal(entries[1].contentRect.height, 30);
});

test('entry shape and fields are unchanged', () => {
  const { service, drain } = makeService({ getDevicePixelRatio: () => 2 });
  const deliveries = [];
  const ro = new service.ResizeObserver((entries, observer) => {
    deliveries.push({ entries, observer });
  });
  const el = makeTarget({ left: 5, top: 7, width: 120, height: 40 });
  ro.observe(el);
  drain();

  assert.equal(deliveries.length, 1);
  const entry = deliveries[0].entries[0];
  assert.deepEqual(Object.keys(entry), [
    'target',
    'contentRect',
    'contentBoxSize',
    'borderBoxSize',
    'devicePixelContentBoxSize',
  ]);
  assert.deepEqual(entry, {
    target: el,
    contentRect: { x: 5, y: 7, top: 7, left: 5, right: 125, bottom: 47, width: 120, height: 40 },
    contentBoxSize: [{ inlineSize: 120, blockSize: 40 }],
    borderBoxSize: [{ inlineSize: 120, blockSize: 40 }],
    devicePixelContentBoxSize: [{ inlineSize: 240, blockSize: 80 }],
  });
  assert.equal(deliveries[0].observer, ro);

  el.rect.left = 1;
  el.rect.top = 2;
  el.rect.width = 64;
  el.rect.height = 32;
  service.checkSizes();
  assert.equal(deliveries.length, 2);
  const next = deliveries[1].entries[0];
  assert.deepEqual(next.contentRect, { x: 1, y: 2, top: 2, left: 1, right: 65, bottom: 34, width: 64, height: 32 });
  assert.deepEqual(next.contentBoxSize, [{ inlineSize: 64, blockSize: 32 }]);
  assert.deepEqual(next.borderBoxSize, [{ inlineSize: 64, blockSize: 32 }]);
  assert.deepEqual(next.devicePixelContentBoxSize, [{ inlineSize: 128, blockSize: 64 }]);
});

test('delivery order: observers in subscribe order, entries in observe order', () => {
  const { service, drain } = makeService();
  const log = [];
  const roOne = new service.ResizeObserver((entries, observer) => {
    log.push({ observer, targets: entries.map((entry) => entry.target) });
  });
  const roTwo = new service.ResizeObserver((entries, observer) => {
    log.push({ observer, targets: entries.map((entry) => entry.target) });
  });
  const a = makeTarget({ width: 10, height: 10 });
  const b = makeTarget({ width: 20, height: 10 });
  const c = makeTarget({ width: 30, height: 10 });
  roOne.observe(a);
  roOne.observe(b);
  roTwo.observe(c);
  drain();
  log.length = 0;

  c.rect.width = 31;
  b.rect.width = 21;
  a.rect.width = 11;
  service.checkSizes();
  assert.deepEqual(log, [
    { observer: roOne, targets: [a, b] },
    { observer: roTwo, targets: [c] },
  ]);

  log.length = 0;
  a.rect.height = 11;
  c.rect.height = 11;
  b.rect.height = 11;
  service.checkSizes();
  assert.deepEqual(log, [
    { observer: roOne, targets: [a, b] },
    { observer: roTwo, targets: [c] },
  ]);
});

test('callback-triggered change is delivered by one follow-up microtask', () => {
  const { service, queue, drain } = makeService();
  const log = [];
  const b = makeTarget({ width: 40, height: 40 });
  const a = makeTarget({ width: 10, height: 10 });
  let responding = false;
  const roB = new service.ResizeObserver((entries, observer) => {
    log.push({ who: 'B', observer, entry: entries[0] });
  });
  const roA = new service.ResizeObserver((entries, observer) => {
    log.push({ who: 'A', observer, entry: entries[0] });
    if (responding && entries[0].target === a) {
      b.rect.width = 45;
    }
  });
  roB.observe(b);
  roA.observe(a);
  drain();
  log.length = 0;

  a.rect.width = 12;
  responding = true;
  service.checkSizes();
  assert.deepEqual(log.map((item) => item.who), ['A'], 'b unchanged in the first pass');
  assert.equal(queue.length, 1, 'exactly one follow-up microtask queued');
  drain();
  assert.deepEqual(log.map((item) => item.who), ['A', 'B']);
  assert.equal(log[1].observer, roB);
  assert.equal(log[1].entry.contentRect.width, 45);
  assert.equal(queue.length, 0, 'bounded follow-up stops after one pass');

  responding = false;
  log.length = 0;
  service.checkSizes();
  assert.deepEqual(log, [], 'no pending change left behind');
});

test('box option gating: border-box ignores inset drift while content-box reports it', () => {
  const { service, drain } = makeService();
  const borderLog = [];
  const contentLog = [];
  const target = makeInsetTarget({ width: 100, height: 50 }, 10);
  const roBorder = new service.ResizeObserver((entries) => { borderLog.push(entries); });
  const roContent = new service.ResizeObserver((entries) => { contentLog.push(entries); });
  roBorder.observe(target, { box: 'border-box' });
  roContent.observe(target, { box: 'content-box' });
  drain();
  borderLog.length = 0;
  contentLog.length = 0;

  target.padding = 20;
  service.checkSizes();
  assert.equal(borderLog.length, 0, 'border box unchanged by padding');
  assert.equal(contentLog.length, 1);
  const entry = contentLog[0][0];
  assert.deepEqual(entry.contentRect, { x: 20, y: 20, top: 20, left: 20, right: 80, bottom: 30, width: 60, height: 10 });
  assert.deepEqual(entry.contentBoxSize, [{ inlineSize: 60, blockSize: 10 }]);
  assert.deepEqual(entry.borderBoxSize, [{ inlineSize: 100, blockSize: 50 }]);

  borderLog.length = 0;
  contentLog.length = 0;
  target.rect.width = 120;
  service.checkSizes();
  assert.equal(borderLog.length, 1);
  assert.equal(contentLog.length, 1);
  assert.deepEqual(borderLog[0][0].borderBoxSize, [{ inlineSize: 120, blockSize: 50 }]);
  assert.equal(borderLog[0][0].contentRect.width, 80);
  assert.equal(contentLog[0][0].contentRect.width, 80);
});

test('device-pixel-content-box gates on device pixels and refreshes the stored snapshot', () => {
  let dpr = 1;
  const { service, drain } = makeService({ getDevicePixelRatio: () => dpr });
  const deliveries = [];
  const ro = new service.ResizeObserver((entries) => { deliveries.push(entries); });
  const el = makeTarget({ width: 100, height: 50 });
  ro.observe(el, { box: 'device-pixel-content-box' });
  drain();
  deliveries.length = 0;

  dpr = 2;
  el.rectCalls = 0;
  service.checkSizes();
  assert.equal(el.rectCalls, 1, 'changed device-pixel target measured once');
  assert.equal(deliveries.length, 1);
  const entry = deliveries[0][0];
  assert.deepEqual(entry.contentBoxSize, [{ inlineSize: 100, blockSize: 50 }]);
  assert.deepEqual(entry.devicePixelContentBoxSize, [{ inlineSize: 200, blockSize: 100 }]);

  service.checkSizes();
  assert.equal(deliveries.length, 1, 'refreshed snapshot does not re-deliver');

  el.rect.height = 60;
  service.checkSizes();
  assert.equal(deliveries.length, 2);
  assert.deepEqual(deliveries[1][0].devicePixelContentBoxSize, [{ inlineSize: 200, blockSize: 120 }]);
});
