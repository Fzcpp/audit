import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { createResizeObserverService } from '../../src/air-webhost/resize-observer.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';

function makeResolver(cssTexts) {
  const compiled = compileCssTextsToRules(cssTexts);
  const harness = createKernelTestHarness(compiled.rules);
  const fallbackViewport = { width: 800, height: 600 };
  const resolveOptionsOf = (options) => ({
    viewport: options && options.viewport && typeof options.viewport === 'object'
      ? options.viewport
      : fallbackViewport,
    allowNodeErrors: true,
  });
  const rootOf = (node) => {
    let cur = node;
    let top = node;
    const seen = new Set();
    while (cur && typeof cur === 'object' && !seen.has(cur)) {
      seen.add(cur);
      top = cur;
      if (!cur.parentNode) break;
      cur = cur.parentNode;
    }
    return top;
  };
  return {
    get kernelFacade() { return harness.kernel; },
    resolveTree: (root, opts) => harness.resolveTree(root, resolveOptionsOf(opts)),
    resolveNode: (node, opts) => {
      harness.resolveTree(rootOf(node), resolveOptionsOf(opts));
      return harness.getStyleRecordV2(node);
    },
    resolvePseudo: (node, pseudo, opts) => {
      harness.resolveTree(rootOf(node), resolveOptionsOf(opts));
      return harness.getStyleRecordV2(node, pseudo);
    },
    getStyleRecordV2: (node, pseudo) => harness.getStyleRecordV2(node, pseudo),
    getStyleRecordV2SideTables: () => harness.getStyleRecordV2SideTables(),
    getComputedBox: (node, pseudo) => harness.getComputedBox(node, pseudo),
    getPseudoContent: (node, pseudo, opts) => harness.getPseudoContent(node, pseudo, resolveOptionsOf(opts)),
    getPseudoRules: (...args) => harness.getPseudoRules(...args),
    getRawCustom: (node, pseudo, opts) => harness.getRawCustom(node, pseudo, opts),
    invalidate: () => 0,
    invalidateAll: () => harness.invalidateAll(),
    dispose: () => harness.dispose(),
  };
}

// M1011 spec-hardening for the virtual ResizeObserver (resize-observer.mjs):
//   - initial observation always fires (even at 0x0) and resolves against the
//     layout rect live at delivery time, so fruit-ninja's
//     `new ResizeObserver(scheduleResize).observe(app)` canvas sizing sees the
//     real box instead of a stale {0,0} snapshot;
//   - entries subtract padding/border for contentRect/contentBoxSize when
//     computed style is reachable (mirrors the typora divergence case:
//     200px border box with 10px padding per side reports a 180px contentRect);
//   - the `box` option selects which box gates notifications, while entries
//     always carry all sizes;
//   - delivery coalesces, unobserve/disconnect stop entries immediately, and
//     re-entrant callbacks cannot loop forever within one frame.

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

test('m1011: initial observation fires at 0x0 and re-resolves against the layout rect at delivery time', async () => {
  const service = createResizeObserverService({});
  const calls = [];
  const el = mockElement(); // laid out after observe() but before the microtask
  const ro = new service.ResizeObserver((entries, observer) => calls.push({ entries, observer }));
  ro.observe(el);
  assert.equal(calls.length, 0, 'initial entry is asynchronous, never synchronous');
  el.width = 640;
  el.height = 480;
  el.left = 12;
  el.top = 24;
  await flushMicrotasks();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].observer, ro);
  assert.equal(calls[0].entries.length, 1);
  const entry = calls[0].entries[0];
  assert.equal(entry.target, el);
  assert.deepEqual(entry.contentRect, {
    x: 12, y: 24, top: 24, left: 12, right: 652, bottom: 504, width: 640, height: 480,
  });
  assert.deepEqual(entry.contentBoxSize, [{ inlineSize: 640, blockSize: 480 }]);
  assert.deepEqual(entry.borderBoxSize, [{ inlineSize: 640, blockSize: 480 }]);
  assert.deepEqual(entry.devicePixelContentBoxSize, [{ inlineSize: 640, blockSize: 480 }]);
  ro.disconnect();
  service.dispose();
});

test('m1011: a legitimately zero width from the layout rect is trusted over stale clientWidth', async () => {
  const service = createResizeObserverService({});
  const calls = [];
  const el = mockElement({ width: 0, height: 50 });
  el.clientWidth = 300; // stale pre-layout reading must not resurrect a 300px box
  el.clientHeight = 999;
  new service.ResizeObserver((entries) => calls.push(entries)).observe(el);
  await flushMicrotasks();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].contentRect.width, 0);
  assert.equal(calls[0][0].contentRect.height, 50);
  assert.deepEqual(calls[0][0].contentBoxSize, [{ inlineSize: 0, blockSize: 50 }]);
  service.dispose();
});

test('m1011: clientWidth/clientHeight still backfill when the rect provider is absent', async () => {
  const service = createResizeObserverService({});
  const calls = [];
  const el = { nodeType: 1, clientWidth: 320, clientHeight: 240 };
  new service.ResizeObserver((entries) => calls.push(entries)).observe(el);
  await flushMicrotasks();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].contentRect.width, 320);
  assert.equal(calls[0][0].contentRect.height, 240);
  service.dispose();
});

test('m1011: observe -> change size -> notify reports each change once and stays silent when unchanged', async () => {
  const service = createResizeObserverService({});
  const el = mockElement({ width: 200, height: 100 });
  const seen = [];
  const ro = new service.ResizeObserver((entries) => {
    seen.push(entries.map((e) => [e.contentRect.width, e.contentRect.height]));
  });
  ro.observe(el);
  await flushMicrotasks();
  assert.deepEqual(seen, [[[200, 100]]]);

  service.checkSizes();
  assert.deepEqual(seen, [[[200, 100]]], 'no size change, no notification');

  el.width = 360;
  service.checkSizes();
  assert.deepEqual(seen, [[[200, 100]], [[360, 100]]]);

  service.checkSizes();
  assert.deepEqual(seen, [[[200, 100]], [[360, 100]]], 'same width written again does not re-notify');

  el.height = 150;
  el.left = 40; // position-only drift must not fabricate a resize entry
  service.checkSizes();
  assert.deepEqual(seen, [[[200, 100]], [[360, 100]], [[360, 150]]]);
  ro.disconnect();
  service.dispose();
});

test('m1011: multiple size changes before delivery coalesce into one entry with the latest size', async () => {
  const service = createResizeObserverService({});
  const el = mockElement({ width: 100, height: 100 });
  const seen = [];
  const ro = new service.ResizeObserver((entries) => seen.push(entries));
  ro.observe(el);
  await flushMicrotasks();
  assert.equal(seen.length, 1);

  // Three layouts land before the next checkSizes delivery: one entry, latest size.
  el.width = 120;
  el.width = 180;
  el.width = 240;
  service.checkSizes();
  assert.equal(seen.length, 2);
  assert.equal(seen[1].length, 1);
  assert.equal(seen[1][0].contentRect.width, 240);

  // A change that returns to the last-reported size before delivery is silent.
  el.width = 999;
  el.width = 240;
  service.checkSizes();
  assert.equal(seen.length, 2);
  ro.disconnect();
  service.dispose();
});

test('m1011: contentRect subtracts padding/border when computed style is reachable (real virtual element)', async () => {
  const doc = buildDocumentFromHtml('<html><body><div id="app"></div></body></html>');
  const resolver = makeResolver(['#app { padding-left: 10px; padding-right: 10px; padding-top: 4px; padding-bottom: 6px;'
    + ' border-left-width: 2px; border-right-width: 2px; border-top-width: 1px; border-bottom-width: 3px; }']);
  const host = createAirWebHost({
    doc,
    viewport: { width: 800, height: 600, dpr: 2 },
    styleResolver: resolver,
  });
  const app = doc.getElementById('app');
  app.getBoundingClientRect = () => ({
    x: 5, y: 7, top: 7, left: 5, right: 205, bottom: 207, width: 200, height: 200,
  });
  const calls = [];
  const ro = new host.window.ResizeObserver((entries) => calls.push(entries));
  ro.observe(app);
  await flushMicrotasks();
  assert.equal(calls.length, 1);
  const entry = calls[0][0];
  assert.equal(entry.target, app);
  // border box 200x200 at (5,7); content box loses 24px horizontally, 14px vertically.
  assert.deepEqual(entry.contentRect, {
    x: 17, y: 12, top: 12, left: 17, right: 193, bottom: 198, width: 176, height: 186,
  });
  assert.deepEqual(entry.contentBoxSize, [{ inlineSize: 176, blockSize: 186 }]);
  assert.deepEqual(entry.borderBoxSize, [{ inlineSize: 200, blockSize: 200 }]);
  assert.deepEqual(entry.devicePixelContentBoxSize, [{ inlineSize: 352, blockSize: 372 }]);
  ro.disconnect();
  host.dispose();
});

test('m1011: border-box observation does not re-notify when only padding changes the content box', async () => {
  const doc = buildDocumentFromHtml('<html><body><div id="app"></div></body></html>');
  const css = ['#app { padding-left: 10px; padding-right: 10px; }'];
  const host = createAirWebHost({
    doc,
    viewport: { width: 800, height: 600, dpr: 1 },
    precompiledRules: { version: 1, rules: compileCssTextsToRules(css).rules },
  });
  const app = doc.getElementById('app');
  let padding = 10;
  app.getBoundingClientRect = () => ({
    x: 0, y: 0, top: 0, left: 0, right: 200, bottom: 100, width: 200, height: 100,
  });
  // Live padding read: the host computed style is rules-driven, so drive the
  // live value through a getComputedStyle override.
  host.window.getComputedStyle = () => ({
    getPropertyValue: (name) => (name === 'padding-left' || name === 'padding-right' ? `${padding}px` : '0px'),
  });

  const borderCalls = [];
  const contentCalls = [];
  const roBorder = new host.window.ResizeObserver((entries) => borderCalls.push(entries));
  const roContent = new host.window.ResizeObserver((entries) => contentCalls.push(entries));
  roBorder.observe(app, { box: 'border-box' });
  roContent.observe(app);
  await flushMicrotasks();
  assert.equal(borderCalls.length, 1);
  assert.equal(contentCalls.length, 1);
  assert.equal(contentCalls[0][0].contentRect.width, 180);

  padding = 30; // content shrinks 180 -> 140, border box stays 200
  host.resize({ width: 801, height: 600, dpr: 1 }); // driving checkSizes through the host wiring
  assert.equal(borderCalls.length, 1, 'border-box observer stays silent on a content-only change');
  assert.equal(contentCalls.length, 2, 'content-box observer reports the content change');
  assert.equal(contentCalls[1][0].contentRect.width, 140);
  assert.equal(contentCalls[1][0].borderBoxSize[0].inlineSize, 200);
  roBorder.disconnect();
  roContent.disconnect();
  host.dispose();
});

test('m1011: box option selects the gating box while entries always carry every size', async () => {
  const service = createResizeObserverService({});
  const el = mockElement({ width: 200, height: 100 });
  const seen = [];
  const ro = new service.ResizeObserver((entries) => seen.push(entries));
  ro.observe(el, { box: 'border-box' });
  await flushMicrotasks();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0][0].borderBoxSize, [{ inlineSize: 200, blockSize: 100 }]);
  assert.deepEqual(seen[0][0].contentBoxSize, [{ inlineSize: 200, blockSize: 100 }]);

  el.width = 260;
  service.checkSizes();
  assert.equal(seen.length, 2);
  assert.equal(seen[1][0].contentRect.width, 260);
  ro.disconnect();
  service.dispose();
});

test('m1011: devicePixelContentBoxSize thresholds notifications only for device-pixel-box observers', async () => {
  const service = createResizeObserverService({ getDevicePixelRatio: () => 2 });
  const el = mockElement({ width: 100.2, height: 50 });
  const contentSeen = [];
  const deviceSeen = [];
  const roContent = new service.ResizeObserver((entries) => contentSeen.push(entries));
  const roDevice = new service.ResizeObserver((entries) => deviceSeen.push(entries));
  roContent.observe(el);
  roDevice.observe(el, { box: 'device-pixel-content-box' });
  await flushMicrotasks();
  assert.equal(contentSeen.length, 1);
  assert.equal(deviceSeen.length, 1);
  assert.equal(deviceSeen[0][0].devicePixelContentBoxSize[0].inlineSize, 200);

  el.width = 100.4; // CSS size unchanged at 100.4 vs reported 100.2 -> content fires; device px 201 vs 200 fires too
  service.checkSizes();
  assert.equal(contentSeen.length, 2);
  assert.equal(deviceSeen.length, 2);
  assert.equal(deviceSeen[1][0].devicePixelContentBoxSize[0].inlineSize, 201);

  el.width = 100.45; // rounds to the same 201 device px: device-box observer must stay silent
  service.checkSizes();
  assert.equal(contentSeen.length, 3, 'content-box observer still sees the CSS size change');
  assert.equal(deviceSeen.length, 2, 'device-pixel observer does not fire on a sub-device-pixel change');
  roContent.disconnect();
  roDevice.disconnect();
  service.dispose();
});

test('m1011: unknown box values throw TypeError and never subscribe on virtual targets', async () => {
  const service = createResizeObserverService({});
  try {
    const el = mockElement({ width: 50, height: 50 });
    const seen = [];
    const ro = new service.ResizeObserver((entries) => seen.push(entries));
    assert.throws(() => ro.observe(el, { box: 'not-a-box' }), TypeError);
    assert.throws(() => ro.observe(el, { box: 42 }), TypeError);
    assert.throws(() => ro.observe(el, { get box() { throw new Error('box getter boom'); } }), /box getter boom/);
    await flushMicrotasks();
    assert.equal(seen.length, 0, 'rejected observe never schedules an initial entry');
    assert.equal(ro._virtualTargets.size, 0);

    ro.observe(el, { box: 'content-box' });
    await flushMicrotasks();
    assert.equal(seen.length, 1);
    el.width = 80;
    service.checkSizes();
    assert.equal(seen.length, 2, 'valid content-box tracking still notifies on change');
    ro.disconnect();
  } finally {
    service.dispose();
  }
});
