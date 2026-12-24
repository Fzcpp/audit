import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTemplateRegistry } from '../../src/runtime/templates.mjs';
import { InstanceStore } from '../../src/runtime/instances.mjs';
import {
  absoluteRect,
  relativeRect,
  hitTest,
  canUseG0,
  setG0Guard,
  getOffset,
} from '../../src/runtime/geometry.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { LayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';
import { createScrollCoordinator } from '../../src/scroll-controller/controller.mjs';
import { createScrollContainer } from '../../src/scroll-controller/scroll-model.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(TEST_DIR, '..', '..', 'src', 'scroll-controller');

test('src/scroll-controller sources are browser-safe pure ESM (no node builtins, dynamic code, or TextEncoder)', () => {
  const files = readdirSync(SRC_DIR).filter((name) => name.endsWith('.mjs')).sort();
  assert.ok(files.includes('scroll-model.mjs'));
  assert.ok(files.includes('controller.mjs'));

  const forbidden = [
    /(?:from|import)\s*['"]node:/,
    /\brequire\s*\(/,
    /(?:^|[^\w$])eval\s*\(/m,
    /new\s+Function\b/,
    /TextEncoder/,
    /TextDecoder/,
  ];
  for (const name of files) {
    const raw = readFileSync(path.join(SRC_DIR, name), 'utf8');
    const source = raw.replace(/\r\n?/g, '\n');
    assert.equal(raw.includes('\r'), false, `${name} uses LF line endings`);
    for (const pattern of forbidden) {
      assert.equal(pattern.test(source), false, `${name} must not match ${String(pattern)}`);
    }
    const specs = [...source.matchAll(/(?:from|import)\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of specs) {
      assert.ok(spec.startsWith('./') || spec.startsWith('../'), `${name} imports relative module '${spec}'`);
    }
  }
});

function makeRuntimeFixture() {
  const runtime = createRuntime({
    templates: [{
      templateId: 'scroll.card',
      componentShapeKey: 'shape:scroll-card',
      skeletonElementCount: 0,
      fields: [],
      slots: [],
    }],
  });
  return runtime;
}

test('G0 integration with InstanceStore + geometry.mjs: setOffset + canUseG0 + absoluteRect + hitTest stay in sync with zero kernel delta', () => {
  const runtime = makeRuntimeFixture();
  const guard = { widthChanged: false, advancesChanged: false, metricsRev: 0, rootPx: 16 };

  const handles = new Map();
  const coord = createScrollCoordinator({
    containerId: 'instance-store-scroll',
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 200, h: 2000 },
  });

  // Mount 6 cards at screen positions localY = i * 100, base rect = scroll-0 screen rect.
  for (let i = 0; i < 6; i += 1) {
    const localY = i * 100;
    const h = runtime.mountInstance('scroll.card', {
      'rect.x0': 10,
      'rect.y0': localY,
      'rect.x1': 190,
      'rect.y1': localY + 60,
    });
    setG0Guard(h, guard);
    assert.equal(canUseG0(h, guard), true);
    handles.set(`card-${i}`, h);
    coord.registerChild(`card-${i}`, {
      localX: 10,
      localY,
      width: 180,
      height: 60,
      depth: i,
      handle: h,
      guard,
    });
  }

  const summary = coord.commit();
  assert.equal(summary.kernelDeltaCalls, 0);

  // 10 coalesced writes -> commit once -> pure G0 offset updates.
  for (let i = 1; i <= 10; i += 1) coord.scrollTop = i * 25; // ends at scrollTop = 250
  coord.commit();

  for (let i = 0; i < 6; i += 1) {
    const key = `card-${i}`;
    const h = handles.get(key);
    const abs = absoluteRect(h);
    const rel = relativeRect(h);
    const expectedY = (i * 100) - 250;
    assert.ok(Math.abs(abs.y0 - expectedY) <= 0.5, `${key} y0=${abs.y0} expected ${expectedY}`);
    assert.equal(rel.y0, i * 100, 'base relative rect unchanged by G0 offset');
    assert.equal(coord.readChildRect(key).y, abs.y0, 'readChildRect matches G0 absoluteRect');
  }

  // Hit test using geometry.hitTest on currently visible handles (paint order back-to-front).
  const visibleHandles = [];
  for (let i = 0; i < 6; i += 1) visibleHandles.push(handles.get(`card-${i}`));
  // At scroll 250: card-2 spans -50..10, card-3 spans 50..110, card-4 spans 150..210.
  const hit = hitTest(visibleHandles, 50, 60);
  assert.equal(hit, handles.get('card-3'));

  // Coordinator own hitTest agrees with G0 hitTest.
  assert.equal(coord.hitTest(50, 60), 'card-3');

  // Same-value commit does not re-mark geometry dirty.
  for (const h of handles.values()) runtime.takeDirty(h);
  coord.commit();
  for (const h of handles.values()) {
    assert.equal(runtime.getDirty(h).flags, 0, 'no repeated G0 writes on idle commit');
  }

  // Dirty GEOM only, never LAYOUT or FIELD (zero kernel layout involvement).
  coord.scrollTop = 300;
  coord.commit();
  const dirty = runtime.getDirty(handles.get('card-3'));
  assert.equal(dirty.geom, true);
  assert.equal(dirty.layout, false);
  assert.equal(dirty.field, false);
});

test('G0 integration with LayoutScheduler.setOrigin: origin-only flush keeps kernelDeltaCalls and sendDelta at 0', () => {
  let sendDeltaCalls = 0;
  let sendFullCalls = 0;
  const session = {
    kernelStepCount: 0,
    sendDelta() {
      sendDeltaCalls += 1;
      throw new Error('sendDelta must not be called for pure scroll origin pan');
    },
    sendFull() {
      sendFullCalls += 1;
      throw new Error('sendFull must not be called for pure scroll origin pan');
    },
  };
  const scheduler = new LayoutScheduler({ session });
  for (let i = 0; i < 5; i += 1) {
    scheduler.registerInstance({
      instanceId: `inst-${i}`,
      relativeRects: [0, i * 80, 100, 40],
      originX: 0,
      originY: 0,
      width: 100,
      height: 40,
    });
  }
  scheduler.flush('initial');

  const shifts = [];
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 100, h: 200 },
    contentSize: { w: 100, h: 800 },
    onOriginShift: (s) => shifts.push(s),
  });
  for (let i = 0; i < 5; i += 1) {
    coord.registerChild(`inst-${i}`, {
      localX: 0,
      localY: i * 80,
      width: 100,
      height: 40,
      instanceId: `inst-${i}`,
      scheduler,
    });
  }
  coord.commit();
  assert.equal(coord.readChildRect('inst-3').y, 240);
  const r3 = scheduler.getRect('inst-3', 0);
  assert.deepEqual([r3.x, r3.y, r3.w, r3.h], [0, 240, 100, 40]);

  for (let s = 10; s <= 100; s += 10) coord.scrollTop = s;
  const summary = coord.commit();

  assert.equal(shifts.length, 1, 'one coalesced onOriginShift (baseline commit had 0 origin shift)');
  assert.equal(shifts[0].dy, -100);
  assert.equal(summary.kernelDeltaCalls, 0);
  assert.equal(sendDeltaCalls, 0);
  assert.equal(sendFullCalls, 0);

  for (let i = 0; i < 5; i += 1) {
    const rect = scheduler.getRect(`inst-${i}`);
    const cr = coord.readChildRect(`inst-${i}`);
    assert.ok(Math.abs(rect.y - ((i * 80) - 100)) <= 0.5, `scheduler rect y=${rect.y} matches localY - 100`);
    assert.ok(Math.abs(rect.y - cr.y) <= 0.5, 'scheduler rect matches coordinator readChildRect');
    assert.equal(rect.width, 100);
    assert.equal(rect.height, 40);
  }
  assert.equal(sendDeltaCalls, 0);
  assert.equal(sendFullCalls, 0);
  assert.equal(scheduler.metrics.kernelDeltaCalls, 0);
  assert.equal(scheduler.kernelStepCount, 0);
});

test('standalone ScrollModel exposes precomputed G0 items usable to drive setOffset without sendDelta', () => {
  const runtime = makeRuntimeFixture();
  const m = createScrollContainer({
    containerId: 'standalone',
    viewportRect: { x: 0, y: 0, w: 100, h: 200 },
    contentSize: { w: 100, h: 1000 },
    overflowY: 'hidden',
  });
  const h = m && runtime.mountInstance('scroll.card', {
    'rect.x0': 0, 'rect.y0': 300, 'rect.x1': 100, 'rect.y1': 350,
  });
  m.registerChild('item', { localX: 0, localY: 300, width: 100, height: 50, handle: h });

  const res = m.setScroll(0, 120);
  assert.equal(res.scrollTop, 120, 'overflow hidden programmatic scroll');
  assert.equal(res.deltaY, 120);
  assert.equal(res.originDeltaY, -120);
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].originY, -120);
  assert.equal(res.items[0].y, 180);
  assert.equal(getOffset(h).y, 0, 'pure model does not touch handle until applyOriginShiftToTargets or autoApplyOrigins');

  m.applyOriginShift(res.originShift);
  assert.equal(getOffset(h).y, -120);
  assert.equal(absoluteRect(h).y0, 180);
});

test('child registered while container is already scrolled gets initial G0 origin applied on first commit', () => {
  const runtime = makeRuntimeFixture();
  const h = runtime.mountInstance('scroll.card', {
    'rect.x0': 0, 'rect.y0': 500, 'rect.x1': 100, 'rect.y1': 550,
  });
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 100, h: 200 },
    contentSize: { w: 100, h: 2000 },
    scrollTop: 120,
  });
  coord.registerChild('late', { localX: 0, localY: 500, width: 100, height: 50, handle: h });
  assert.equal(absoluteRect(h).y0, 500, 'before commit handle still at scroll-0 base position');
  coord.commit();
  assert.equal(getOffset(h).y, -120);
  assert.equal(absoluteRect(h).y0, 380, 'first commit applies cumulative -scrollTop origin to late child');
});

test('P1-1 regression: re-registering a panned child to change width keeps G0 origin aligned with localY - scrollTop', () => {
  const runtime = makeRuntimeFixture();
  const h = runtime.mountInstance('scroll.card', {
    'rect.x0': 0, 'rect.y0': 300, 'rect.x1': 100, 'rect.y1': 330,
  });
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 200, h: 2000 },
  });
  coord.registerChild('a', { localX: 0, localY: 300, width: 50, height: 30, handle: h });
  coord.scrollTop = 100;
  coord.commit();
  assert.equal(absoluteRect(h).y0, 200);
  assert.equal(coord.readChildRect('a').y, 200);

  coord.registerChild('a', { localX: 0, localY: 300, width: 60, height: 30, handle: h });
  coord.scrollTop = 150;
  coord.commit();

  assert.equal(absoluteRect(h).y0, 150, 'handle actual position equals localY - scrollTop (300 - 150 = 150), no stacked -100');
  assert.equal(coord.readChildRect('a').y, 150);
  assert.equal(coord.readChildRect('a').width, 60);

  coord.updateChild('a', { width: 80 });
  coord.scrollTop = 200;
  coord.commit();
  assert.equal(absoluteRect(h).y0, 100);
  assert.equal(coord.readChildRect('a').y, 100);
  assert.equal(coord.readChildRect('a').width, 80);

  const lsShifts = [];
  const scheduler = new LayoutScheduler({
    session: { sendDelta() { throw new Error('no sendDelta'); }, sendFull() { throw new Error('no sendFull'); } },
  });
  scheduler.registerInstance({ instanceId: 's-a', relativeRects: [0, 300, 100, 30], width: 100, height: 30 });
  scheduler.flush('init');
  const lcoord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 200, h: 2000 },
    onOriginShift: (s) => lsShifts.push(s),
  });
  lcoord.registerChild('s-a', { localX: 0, localY: 300, width: 50, height: 30, instanceId: 's-a', scheduler });
  lcoord.scrollTop = 100;
  lcoord.commit();
  lcoord.registerChild('s-a', { localX: 0, localY: 300, width: 60, height: 30, instanceId: 's-a', scheduler });
  lcoord.scrollTop = 150;
  lcoord.commit();
  assert.equal(scheduler.getRect('s-a').y, 150);
  assert.equal(lcoord.readChildRect('s-a').y, 150);
});

test('P2-1 regression: child registered at nonzero initial scrollTop syncs handle on immediate readChildRect before commit', () => {
  const runtime = makeRuntimeFixture();
  const h = runtime.mountInstance('scroll.card', {
    'rect.x0': 0, 'rect.y0': 500, 'rect.x1': 100, 'rect.y1': 550,
  });
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 100, h: 200 },
    contentSize: { w: 100, h: 2000 },
    scrollTop: 120,
  });
  coord.registerChild('late', { localY: 500, localX: 0, width: 100, height: 50, handle: h });

  assert.equal(coord.syncFlushCount, 0);
  const rect = coord.readChildRect('late');
  assert.equal(rect.y, 380, 'readChildRect returns localY - scrollTop = 380');
  assert.equal(absoluteRect(h).y0, 380, 'handle absoluteRect already shifted by -120 after readChildRect');
  assert.equal(coord.syncFlushCount, 1, 'syncFlushCount incremented for the pre-commit sync flush');

  coord.commit();
  assert.equal(absoluteRect(h).y0, 380, 'subsequent commit does not double-offset');
  assert.equal(getOffset(h).y, -120);
});

test('round-3 regression 1: updateChild localY at scrollTop=0 commits new base to handle immediately and stays idempotent', () => {
  const runtime = makeRuntimeFixture();
  const h = runtime.mountInstance('scroll.card', {
    'rect.x0': 0, 'rect.y0': 300, 'rect.x1': 100, 'rect.y1': 330,
  });
  const hf = runtime.mountInstance('scroll.card', {
    'rect.x0': 10, 'rect.y0': 20, 'rect.x1': 110, 'rect.y1': 50,
  });
  const shifts = [];
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 200, h: 2000 },
    onOriginShift: (s) => shifts.push(s),
  });
  coord.registerChild('a', { localX: 0, localY: 300, width: 100, height: 30, handle: h });
  coord.registerChild('fixed-a', { localX: 10, localY: 20, width: 100, height: 30, handle: hf, fixedInScroll: true });
  coord.commit();
  assert.equal(shifts.length, 0, 'initial baseline needs no origin shift');

  coord.updateChild('a', { localY: 400 });
  coord.commit();
  assert.equal(absoluteRect(h).y0, 400, 'handle y0 updated to new localY 400 at scrollTop=0');
  assert.equal(coord.readChildRect('a').y, 400);
  assert.equal(shifts.length, 1, 'base change emits one flush');

  coord.updateChild('fixed-a', { localY: 45 });
  coord.commit();
  assert.equal(absoluteRect(hf).y0, 45, 'fixed child localY change also applied without scroll');
  assert.equal(coord.readChildRect('fixed-a').y, 45);

  const countAfterBaseChange = shifts.length;
  runtime.takeDirty(h);
  coord.commit();
  coord.commit();
  assert.equal(shifts.length, countAfterBaseChange, 'repeated commit() is idempotent with no extra shifts');
  assert.equal(runtime.getDirty(h).flags, 0, 'no dirty flag re-written on repeated commit');
});

test('round-3 regression 2: updateChild localX at scrollLeft=0 updates handle and fixed child, and readChildRect syncs pre-commit', () => {
  const runtime = makeRuntimeFixture();
  const h = runtime.mountInstance('scroll.card', {
    'rect.x0': 20, 'rect.y0': 50, 'rect.x1': 120, 'rect.y1': 90,
  });
  const hf = runtime.mountInstance('scroll.card', {
    'rect.x0': 5, 'rect.y0': 10, 'rect.x1': 105, 'rect.y1': 50,
  });
  const shifts = [];
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 2000, h: 2000 },
    onOriginShift: (s) => shifts.push(s),
  });
  coord.registerChild('a', { localX: 20, localY: 50, width: 100, height: 40, handle: h });
  coord.registerChild('fixed-a', { localX: 5, localY: 10, width: 100, height: 40, handle: hf, position: 'fixed' });
  coord.commit();
  assert.equal(shifts.length, 0);

  coord.updateChild('a', { localX: 140 });
  coord.updateChild('fixed-a', { localX: 60 });
  assert.equal(coord.readChildRect('fixed-a').x, 60, 'readChildRect before commit returns updated localX');
  assert.equal(absoluteRect(hf).x0, 60, 'readChildRect flushes pending base update to fixed handle');
  assert.equal(absoluteRect(h).x0, 140, 'readChildRect flushes pending base update to scrolled handle too');

  coord.commit();
  assert.equal(absoluteRect(h).x0, 140);
  assert.equal(absoluteRect(hf).x0, 60);
  const afterCount = shifts.length;
  coord.commit();
  assert.equal(shifts.length, afterCount, 'second commit does not emit extra shift');

  coord.updateChild('a', { localX: 10 });
  coord.commit();
  assert.equal(absoluteRect(h).x0, 10);
  assert.equal(coord.readChildRect('a').x, 10);
  assert.equal(coord.readChildRect('a').y, 50, 'y unchanged');
});
