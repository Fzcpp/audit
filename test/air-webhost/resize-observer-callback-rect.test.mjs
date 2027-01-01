import test from 'node:test';
import assert from 'node:assert/strict';

import { createResizeObserverService } from '../../src/air-webhost/resize-observer.mjs';
import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import * as airWebHost from '../../src/air-webhost/resize-observer.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

// M1340 runtime checks for the virtual ResizeObserver (src/air-webhost/
// resize-observer.mjs). Pure Node, no browser:
//   - observe(el) delivers one asynchronous initial entry whose contentRect /
//     contentBoxSize / borderBoxSize / devicePixelContentBoxSize match the
//     element's box using the same field shape as a browser ResizeObserverEntry;
//   - a changed size reports on the next notification pass (checkSizes /
//     host.resize) while unchanged sizes stay silent across frames;
//   - unobserve(el) stops that element only and disconnect() clears all targets;
//   - a callback that changes ANOTHER observed element gets one bounded
//     follow-up delivery on a microtask without unbounded synchronous recursion.

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

function mockElement(box = {}) {
  const el = {
    nodeType: 1,
    width: box.width ?? 0,
    height: box.height ?? 0,
    left: box.left ?? 0,
    top: box.top ?? 0,
    getBoundingClientRect() {
      return {
        x: this.left, y: this.top, left: this.left, top: this.top,
        right: this.left + this.width, bottom: this.top + this.height,
        width: this.width, height: this.height,
      };
    },
  };
  return el;
}

function styledMock({ width, height, padding = 0, border = 0, left = 0, top = 0 }) {
  const el = mockElement({ width, height, left, top });
  const insets = { padding, border };
  el._insets = insets;
  el.ownerDocument = {
    defaultView: {
      getComputedStyle: () => ({
        getPropertyValue: (name) => {
          if (name.startsWith('padding-')) return `${insets.padding}px`;
          if (name.startsWith('border-')) return `${insets.border}px`;
          return '0px';
        },
      }),
    },
  };
  return el;
}

function assertSizeEntryList(list, inlineSize, blockSize) {
  assert.equal(Array.isArray(list), true, 'box size list must be an array');
  assert.equal(list.length, 1);
  assert.deepEqual(Object.keys(list[0]).sort(), ['blockSize', 'inlineSize']);
  assert.equal(typeof list[0].inlineSize, 'number');
  assert.equal(typeof list[0].blockSize, 'number');
  assert.deepEqual(list[0], { inlineSize, blockSize });
}

test('m1340: module exports and host registration expose a working ResizeObserver constructor', async () => {
  assert.equal(typeof createResizeObserverService, 'function');
  assert.equal(airWebHost.createResizeObserverService, createResizeObserverService);

  const service = createResizeObserverService({});
  assert.deepEqual(Object.keys(service).sort(), ['ResizeObserver', 'checkSizes', 'dispose']);
  assert.equal(typeof service.ResizeObserver, 'function');
  assert.equal(service.ResizeObserver.name, 'ResizeObserver');
  assert.equal(typeof service.checkSizes, 'function');
  assert.equal(typeof service.dispose, 'function');

  assert.throws(() => new service.ResizeObserver('not a function'), TypeError);
  const ro = new service.ResizeObserver(() => {});
  for (const method of ['observe', 'unobserve', 'disconnect', 'takeRecords']) {
    assert.equal(typeof ro[method], 'function');
  }
  assert.throws(() => ro.observe(null), TypeError);
  assert.throws(() => ro.observe(42), TypeError);

  const doc = buildDocumentFromHtml('<html><body><div id="app"></div></body></html>');
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 } });
  assert.equal(typeof host.window.ResizeObserver, 'function');
  assert.equal(host.window.ResizeObserver, host.ResizeObserver);
  assert.equal(host.window.ResizeObserver.name, 'ResizeObserver');
  const seen = [];
  const app = doc.getElementById('app');
  let size = 300;
  app.getBoundingClientRect = () => ({
    x: 0, y: 0, top: 0, left: 0, right: size, bottom: size, width: size, height: size,
  });
  const hostRo = new host.window.ResizeObserver((entries) => seen.push(entries));
  hostRo.observe(app);
  await flushMicrotasks();
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0].contentRect.width, 300);
  size = 420;
  host.resize({ width: 801, height: 600, dpr: 1 });
  assert.equal(seen.length, 2, 'host.resize drives the observer notification pass');
  assert.equal(seen[1][0].contentRect.width, 420);
  hostRo.disconnect();
  ro.disconnect();
  service.dispose();
  host.dispose();
});

test('m1340: observe(el) delivers an async initial entry with browser-shaped rect and box sizes', async () => {
  const service = createResizeObserverService({});
  const el = mockElement({ width: 640, height: 480, left: 12, top: 24 });
  const calls = [];
  const ro = new service.ResizeObserver((entries, observer) => calls.push({ entries, observer }));
  ro.observe(el);
  assert.equal(calls.length, 0, 'initial entry is asynchronous, never synchronous');

  await flushMicrotasks();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].observer, ro, 'callback receives the observer instance');
  assert.equal(calls[0].entries.length, 1);
  const entry = calls[0].entries[0];
  assert.equal(entry.target, el);
  assert.deepEqual(entry.contentRect, {
    x: 12, y: 24, top: 24, left: 12, right: 652, bottom: 504, width: 640, height: 480,
  });
  for (const key of ['x', 'y', 'top', 'left', 'right', 'bottom', 'width', 'height']) {
    assert.equal(typeof entry.contentRect[key], 'number', `contentRect.${key} must be numeric`);
    assert.equal(Number.isFinite(entry.contentRect[key]), true);
  }
  assertSizeEntryList(entry.borderBoxSize, 640, 480);
  assertSizeEntryList(entry.contentBoxSize, 640, 480);
  assertSizeEntryList(entry.devicePixelContentBoxSize, 640, 480);

  ro.disconnect();
  service.dispose();
});

test('m1340: content rect subtracts padding/border and device boxes scale by DPR', async () => {
  const service = createResizeObserverService({ getDevicePixelRatio: () => 1.5 });
  const el = styledMock({
    width: 200, height: 100, left: 5, top: 7, padding: 10, border: 2,
  });
  const seen = [];
  const ro = new service.ResizeObserver((entries) => seen.push(entries[0]));
  ro.observe(el);
  await flushMicrotasks();
  assert.equal(seen.length, 1);
  const entry = seen[0];
  // Border box 200x100 at (5,7); 2px borders + 10px padding eat 24x24.
  assert.deepEqual(entry.contentRect, {
    x: 17, y: 19, top: 19, left: 17, right: 193, bottom: 95, width: 176, height: 76,
  });
  assertSizeEntryList(entry.borderBoxSize, 200, 100);
  assertSizeEntryList(entry.contentBoxSize, 176, 76);
  assertSizeEntryList(entry.devicePixelContentBoxSize, 264, 114);
  ro.disconnect();
  service.dispose();
});

test('m1340: changed size delivers updated entry on the next pass; unchanged size never refires', async () => {
  const service = createResizeObserverService({});
  const el = mockElement({ width: 200, height: 100 });
  const seen = [];
  const ro = new service.ResizeObserver((entries) => {
    seen.push(entries.map((e) => [e.contentRect.width, e.contentRect.height]));
  });
  ro.observe(el);
  await flushMicrotasks();
  assert.deepEqual(seen, [[[200, 100]]]);

  // Several observer notification passes with no layout change stay silent.
  for (let i = 0; i < 5; i += 1) service.checkSizes();
  assert.deepEqual(seen, [[[200, 100]]], 'unchanged size must not refire every frame');

  el.width = 360;
  service.checkSizes();
  assert.deepEqual(seen, [[[200, 100]], [[360, 100]]]);
  for (let i = 0; i < 3; i += 1) service.checkSizes();
  assert.deepEqual(seen, [[[200, 100]], [[360, 100]]], 'stable size after change stays silent');

  el.height = 150;
  el.left = 40; // position-only drift must not fabricate a resize entry
  service.checkSizes();
  assert.deepEqual(seen, [[[200, 100]], [[360, 100]], [[360, 150]]]);
  ro.disconnect();
  service.dispose();
});

test('m1340: changed size updates every box field of the delivered entry', async () => {
  const service = createResizeObserverService({ getDevicePixelRatio: () => 2 });
  const el = styledMock({ width: 100, height: 80, padding: 5, border: 1 });
  const seen = [];
  const ro = new service.ResizeObserver((entries) => seen.push(entries[0]));
  ro.observe(el);
  await flushMicrotasks();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].contentBoxSize, [{ inlineSize: 88, blockSize: 68 }]);

  el.width = 150;
  el.height = 120;
  service.checkSizes();
  assert.equal(seen.length, 2);
  assert.equal(seen[1].contentRect.width, 138);
  assert.equal(seen[1].contentRect.height, 108);
  assertSizeEntryList(seen[1].borderBoxSize, 150, 120);
  assertSizeEntryList(seen[1].contentBoxSize, 138, 108);
  assertSizeEntryList(seen[1].devicePixelContentBoxSize, 276, 216);
  ro.disconnect();
  service.dispose();
});

test('m1340: unobserve(el) stops callbacks for el only and allows a fresh re-observe', async () => {
  const service = createResizeObserverService({});
  const a = mockElement({ width: 100, height: 100 });
  const b = mockElement({ width: 50, height: 50 });
  const calls = [];
  const ro = new service.ResizeObserver((entries) => {
    calls.push(entries.map((e) => [e.target === a ? 'a' : 'b', e.contentRect.width]));
  });
  ro.observe(a);
  ro.observe(b);
  await flushMicrotasks();
  assert.deepEqual(calls, [[['a', 100]], [['b', 50]]]);

  ro.unobserve(a);
  a.width = 999;
  b.width = 75;
  service.checkSizes();
  assert.deepEqual(calls, [[['a', 100]], [['b', 50]], [['b', 75]]], 'unobserved el stays silent');
  a.width = 123;
  service.checkSizes();
  assert.equal(calls.length, 3, 'further changes to the unobserved el stay silent');

  ro.observe(a);
  await flushMicrotasks();
  assert.deepEqual(calls.at(-1), [['a', 123]], 're-observe delivers a fresh initial entry');
  ro.disconnect();
  service.dispose();
});

test('m1340: disconnect() clears all targets and suppresses both pending and later entries', async () => {
  const service = createResizeObserverService({});
  const a = mockElement({ width: 100, height: 100 });
  const b = mockElement({ width: 200, height: 200 });
  const c = mockElement({ width: 10, height: 10 });
  const calls = [];
  const ro = new service.ResizeObserver((entries) => calls.push(entries.length));
  ro.observe(a);
  ro.observe(b);
  await flushMicrotasks();
  assert.deepEqual(calls, [1, 1]);

  ro.observe(c); // pending initial entry
  ro.disconnect();
  assert.equal(ro._virtualTargets.size, 0, 'disconnect clears every virtual target');
  assert.equal(ro._nativeTargets.size, 0);

  a.width = 150;
  b.width = 250;
  c.width = 30;
  service.checkSizes();
  await flushMicrotasks();
  assert.deepEqual(calls, [1, 1], 'no pending or later entries after disconnect');

  ro.observe(a); // re-observe after disconnect starts fresh
  await flushMicrotasks();
  assert.deepEqual(calls, [1, 1, 1]);
  assert.equal(ro._virtualTargets.size, 1);
  ro.disconnect();
  service.dispose();
});

test('m1340: callback changing ANOTHER observed element gets one follow-up delivery without sync recursion', async () => {
  const service = createResizeObserverService({});
  const a = mockElement({ width: 100, height: 100 });
  const b = mockElement({ width: 100, height: 100 });
  const log = [];
  let armed = false;
  const ro = new service.ResizeObserver((entries) => {
    for (const entry of entries) {
      const label = entry.target === a ? 'a' : 'b';
      log.push([label, entry.contentRect.width]);
      if (armed && label === 'a') {
        // Resize a sibling target from inside the callback and ask for a
        // synchronous re-check; the guard must defer it, not recurse.
        b.width = entry.contentRect.width * 2;
        service.checkSizes();
      }
    }
  });
  ro.observe(a);
  ro.observe(b);
  await flushMicrotasks();
  assert.deepEqual(log, [['a', 100], ['b', 100]]);

  armed = true;
  a.width = 200;
  service.checkSizes();
  assert.deepEqual(log, [['a', 100], ['b', 100], ['a', 200]], 'follow-up is not delivered synchronously');

  await flushMicrotasks();
  assert.deepEqual(
    log,
    [['a', 100], ['b', 100], ['a', 200], ['b', 400]],
    'changed sibling gets exactly one follow-up delivery with the new size',
  );

  service.checkSizes();
  await flushMicrotasks();
  assert.equal(log.length, 4, 'unchanged follow-up targets stay silent afterwards');
  ro.disconnect();
  service.dispose();
});

test('m1340: cascading cross-target mutations stay bounded per notification pass', async () => {
  const service = createResizeObserverService({});
  const a = mockElement({ width: 10, height: 10 });
  const b = mockElement({ width: 10, height: 10 });
  let delivered = [];
  let depth = 0;
  const ro = new service.ResizeObserver((entries) => {
    depth += 1;
    try {
      for (const entry of entries) {
        delivered.push(entry.target === a ? 'a' : 'b');
        // Every delivery mutates the OTHER target and requests a re-check:
        // a naive re-entrant implementation would recurse forever.
        if (entry.target === a) b.width += 1;
        else a.width += 1;
        service.checkSizes();
      }
    } finally {
      depth -= 1;
    }
  });
  ro.observe(a);
  ro.observe(b);
  await flushMicrotasks();
  assert.equal(depth, 0, 'no callback is left on the stack');
  assert.ok(delivered.length >= 2 && delivered.length <= 4,
    `initial cascade bounded, got ${delivered.length}: ${delivered}`);

  for (let frame = 0; frame < 4; frame += 1) {
    delivered = [];
    assert.doesNotThrow(() => service.checkSizes());
    await flushMicrotasks();
    assert.deepEqual(delivered, ['a', 'b'],
      `frame ${frame} delivers each changed target at most once (bounded follow-up)`);
  }

  ro.disconnect();
  a.width = 999;
  b.width = 999;
  service.checkSizes();
  await flushMicrotasks();
  assert.deepEqual(delivered, ['a', 'b'], 'disconnected cascade is silent');
  service.dispose();
});

test('m1340: re-observing an observed virtual element updates its box option without re-firing', async () => {
  const service = createResizeObserverService({});
  const el = styledMock({ width: 200, height: 100, padding: 10 });
  const seen = [];
  const ro = new service.ResizeObserver((entries) => {
    seen.push([entries[0].borderBoxSize[0].inlineSize, entries[0].contentBoxSize[0].inlineSize]);
  });
  ro.observe(el);
  await flushMicrotasks();
  assert.deepEqual(seen, [[200, 180]]);

  ro.observe(el, { box: 'border-box' });
  await flushMicrotasks();
  assert.equal(seen.length, 1, 're-observe does not fire another initial entry');

  el._insets.padding = 30; // content 180 -> 140, border box stays 200
  service.checkSizes();
  assert.equal(seen.length, 1, 'updated border-box option ignores content-only changes');

  el.width = 240; // border box 200 -> 240, content 140 -> 180
  service.checkSizes();
  assert.deepEqual(seen, [[200, 180], [240, 180]]);

  ro.observe(el, { box: 'content-box' });
  el._insets.padding = 50; // border box stays 240, content 180 -> 140
  service.checkSizes();
  assert.deepEqual(seen, [[200, 180], [240, 180], [240, 140]],
    'switching back to content-box gates on the content box again');
  ro.disconnect();
  service.dispose();
});
