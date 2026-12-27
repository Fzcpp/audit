import test from 'node:test';
import assert from 'node:assert/strict';
import { createScrollContainer } from '../../src/scroll-controller/scroll-model.mjs';
import { createScrollCoordinator } from '../../src/scroll-controller/controller.mjs';
import {
  normalizeScrollIntoViewOptions,
  computeScrollIntoViewAxis,
  computeScrollIntoViewTarget,
} from '../../src/scroll-controller/scroll-into-view.mjs';

function makeModel(scrollTop = 0, scrollLeft = 0) {
  // viewport 200x300, content 1000x2000 -> maxScrollLeft 800, maxScrollTop 1700
  const m = createScrollContainer({
    containerId: 'siv',
    viewportRect: { x: 0, y: 0, w: 200, h: 300 },
    contentSize: { w: 1000, h: 2000 },
  });
  if (scrollTop !== 0 || scrollLeft !== 0) m.setScroll(scrollLeft, scrollTop);
  return m;
}

test('M902 SIV options: defaults, booleans, and validation', () => {
  assert.deepEqual(normalizeScrollIntoViewOptions(undefined), { block: 'start', inline: 'nearest' });
  assert.deepEqual(normalizeScrollIntoViewOptions(true), { block: 'start', inline: 'nearest' });
  assert.deepEqual(normalizeScrollIntoViewOptions(false), { block: 'end', inline: 'nearest' });
  assert.deepEqual(normalizeScrollIntoViewOptions({}), { block: 'start', inline: 'nearest' });
  assert.deepEqual(normalizeScrollIntoViewOptions({ block: 'center' }), { block: 'center', inline: 'nearest' });
  assert.deepEqual(normalizeScrollIntoViewOptions({ inline: 'end' }), { block: 'start', inline: 'end' });
  assert.throws(() => normalizeScrollIntoViewOptions({ block: 'middle' }), RangeError);
  assert.throws(() => normalizeScrollIntoViewOptions({ inline: 'startt' }), RangeError);
  assert.throws(() => normalizeScrollIntoViewOptions(null), TypeError);
  assert.throws(() => normalizeScrollIntoViewOptions('start'), TypeError);
  assert.throws(() => normalizeScrollIntoViewOptions(0), TypeError);
});

test('M902 SIV axis: start/center/end align the effective box and clamp to [0, max]', () => {
  const base = { clientSize: 300, currentScroll: 0, maxScroll: 1700 };
  // Target [500, 550] (size 50)
  assert.equal(computeScrollIntoViewAxis({ ...base, targetStart: 500, targetSize: 50, alignment: 'start' }).target, 500);
  // center: (500 + 550)/2 - 150 = 375
  assert.equal(computeScrollIntoViewAxis({ ...base, targetStart: 500, targetSize: 50, alignment: 'center' }).target, 375);
  // end: 550 - 300 = 250
  const end = computeScrollIntoViewAxis({ ...base, targetStart: 500, targetSize: 50, alignment: 'end' });
  assert.equal(end.target, 250);
  assert.equal(end.delta, 250);

  // Clamping at both bounds.
  assert.equal(computeScrollIntoViewAxis({ ...base, targetStart: 1900, targetSize: 50, alignment: 'start' }).target, 1700);
  assert.equal(computeScrollIntoViewAxis({ ...base, targetStart: 10, targetSize: 50, alignment: 'end' }).target, 0);
  assert.equal(computeScrollIntoViewAxis({ ...base, targetStart: 0, targetSize: 50, alignment: 'center' }).target, 0);

  // Scroll-margin expands the effective box on both sides: [500-20, 550+30] = [480, 580]
  const margined = computeScrollIntoViewAxis({
    ...base, targetStart: 500, targetSize: 50, alignment: 'end', marginStart: 20, marginEnd: 30,
  });
  assert.equal(margined.effectiveStart, 480);
  assert.equal(margined.effectiveEnd, 580);
  assert.equal(margined.target, 280);

  assert.throws(() => computeScrollIntoViewAxis({ ...base, targetStart: 0, targetSize: -1, alignment: 'start' }), RangeError);
  assert.throws(() => computeScrollIntoViewAxis({ ...base, targetStart: 0, targetSize: 10, alignment: 'middle' }), RangeError);
  assert.throws(() => computeScrollIntoViewAxis({ ...base, targetStart: 0, targetSize: 10 }), RangeError);
});

test('M902 SIV axis: nearest moves minimally, and not at all when fully visible', () => {
  const base = { clientSize: 300, maxScroll: 1700 };
  // Already fully visible in [0, 300]: no move.
  const vis = computeScrollIntoViewAxis({ ...base, currentScroll: 0, targetStart: 100, targetSize: 50, alignment: 'nearest' });
  assert.equal(vis.target, 0);
  assert.equal(vis.changed, false);

  // Below the window: align its end edge to the window bottom (400 - 300 = 100 < start 300).
  const below = computeScrollIntoViewAxis({ ...base, currentScroll: 0, targetStart: 350, targetSize: 50, alignment: 'nearest' });
  assert.equal(below.target, 100);
  assert.equal(below.changed, true);

  // Above the window: align start edge to window top.
  const above = computeScrollIntoViewAxis({ ...base, currentScroll: 500, targetStart: 350, targetSize: 50, alignment: 'nearest' });
  assert.equal(above.target, 350);

  // Partially clipped at the bottom edge (280..330 vs window [0,300]): minimal push = 30.
  const clip = computeScrollIntoViewAxis({ ...base, currentScroll: 0, targetStart: 280, targetSize: 50, alignment: 'nearest' });
  assert.equal(clip.target, 30);

  // Partially clipped at the top edge (window [500,800], target [470,520]): minimal pull = 30.
  const clipTop = computeScrollIntoViewAxis({ ...base, currentScroll: 500, targetStart: 470, targetSize: 50, alignment: 'nearest' });
  assert.equal(clipTop.target, 470);

  // Exactly filling the window at its current position: no move.
  const exact = computeScrollIntoViewAxis({ ...base, currentScroll: 200, targetStart: 200, targetSize: 300, alignment: 'nearest' });
  assert.equal(exact.target, 200);
  assert.equal(exact.changed, false);
});

test('M902 SIV axis: nearest with a target larger than the window follows CSSOM View edge rules', () => {
  const base = { clientSize: 300, maxScroll: 1700 };
  // Both edges outside (target [0,600] straddles window [100,400] on both sides): do nothing.
  const bothOut = computeScrollIntoViewAxis({ ...base, currentScroll: 100, targetStart: 0, targetSize: 600, alignment: 'nearest' });
  assert.equal(bothOut.target, 100, 'both edges outside -> do nothing');
  assert.equal(bothOut.changed, false);

  // Only the start edge outside above (target [0,400], window [100,400]; end edge inside):
  // align start -> 0.
  const startOut = computeScrollIntoViewAxis({ ...base, currentScroll: 100, targetStart: 0, targetSize: 400, alignment: 'nearest' });
  assert.equal(startOut.target, 0);

  // Straddling the top with the end edge inside (target [400,800], window [500,800]):
  // start edge outside above -> align start -> 400.
  const straddle = computeScrollIntoViewAxis({ ...base, currentScroll: 500, targetStart: 400, targetSize: 400, alignment: 'nearest' });
  assert.equal(straddle.target, 400);

  // Target entirely above the window: align start -> 0.
  const above = computeScrollIntoViewAxis({ ...base, currentScroll: 500, targetStart: 0, targetSize: 400, alignment: 'nearest' });
  assert.equal(above.target, 0);

  // Target entirely below: align end, 1000 - 300 = 700.
  const below = computeScrollIntoViewAxis({ ...base, currentScroll: 0, targetStart: 600, targetSize: 400, alignment: 'nearest' });
  assert.equal(below.target, 700);
});

test('M902 fix: nearest with effSize === clientSize partially out does not move (CSSOM strict sizes)', () => {
  const base = { clientSize: 300, maxScroll: 1700 };
  // Target [250,550] is exactly window-sized and partially below window [0,300]: the CSSOM
  // rules compare sizes strictly (size < box / size > box), so no alignment fires.
  const below = computeScrollIntoViewAxis({ ...base, currentScroll: 0, targetStart: 250, targetSize: 300, alignment: 'nearest' });
  assert.equal(below.target, 0, 'equal-size below: no-op');
  assert.equal(below.changed, false);
  // Same target partially above window [500,800]: still no-op.
  const above = computeScrollIntoViewAxis({ ...base, currentScroll: 500, targetStart: 250, targetSize: 300, alignment: 'nearest' });
  assert.equal(above.target, 500, 'equal-size above: no-op');
  assert.equal(above.changed, false);
  // Flush equal-size still no-ops (pre-existing behaviour pinned).
  const flush = computeScrollIntoViewAxis({ ...base, currentScroll: 200, targetStart: 200, targetSize: 300, alignment: 'nearest' });
  assert.equal(flush.target, 200);
});

test('M902 fix: nearest moves a wholly-outside smaller/larger target to its nearer edge', () => {
  const base = { clientSize: 300, maxScroll: 1700 };
  // Wholly above: [0,50] vs window [500,800] -> align start 0.
  const aboveSmall = computeScrollIntoViewAxis({ ...base, currentScroll: 500, targetStart: 0, targetSize: 50, alignment: 'nearest' });
  assert.equal(aboveSmall.target, 0);
  // Wholly below larger: [600,1000] vs [0,300] -> align end 700.
  const belowLarge = computeScrollIntoViewAxis({ ...base, currentScroll: 0, targetStart: 600, targetSize: 400, alignment: 'nearest' });
  assert.equal(belowLarge.target, 700);
  // Larger with only its start edge outside above (end inside): [100,500] vs [300,600] -> align
  // start 100 (CSSOM nested case A-out & size>box & B-inside).
  const aOut = computeScrollIntoViewAxis({ ...base, currentScroll: 300, targetStart: 100, targetSize: 400, alignment: 'nearest' });
  assert.equal(aOut.target, 100);
});

test('M902 SIV model: default options are block start, inline nearest', () => {
  const m = makeModel();
  m.registerChild('low', { localX: 600, localY: 900, width: 60, height: 50 });

  const start = m.scrollChildIntoView('low');
  assert.equal(start.block, 'start');
  assert.equal(start.inline, 'nearest');
  assert.equal(m.scrollTop, 900, 'block start aligns target top to window top');
  assert.equal(m.scrollLeft, 460, 'inline nearest aligns the target end edge (660) to the window end (460 + 200)');
});

test('M902 SIV model: child alignment scenarios', () => {
  const m = makeModel();
  m.registerChild('low', { localX: 100, localY: 900, width: 60, height: 50 });

  // block start (default), inline nearest. X already fully visible in [0,200] -> no X move.
  const r1 = m.scrollChildIntoView('low');
  assert.deepEqual(
    { sl: r1.scrollLeft, st: r1.scrollTop, dx: r1.deltaX, dy: r1.deltaY, changed: r1.changed },
    { sl: 0, st: 900, dx: 0, dy: 900, changed: true },
  );
  assert.equal(m.scrollTop, 900);
  assert.equal(m.scrollLeft, 0);

  // Center the block axis: Y center = 925 - 150 = 775. Inline is left nearest (already
  // fully visible at scrollLeft 0) so X does not move.
  const r2 = m.scrollChildIntoView('low', { block: 'center' });
  assert.equal(r2.scrollTop, 775);
  assert.equal(r2.scrollLeft, 0);
  assert.equal(m.scrollTop, 775);

  // End both axes: Y end = 950 - 300 = 650. X end = 160 - 200 = -40 -> clamp 0.
  const r3 = m.scrollChildIntoView('low', { block: 'end', inline: 'end' });
  assert.equal(r3.scrollTop, 650);
  assert.equal(m.scrollTop, 650);

  // Nearest already-visible: window Y [650, 950] contains [900, 950] exactly -> no move.
  const r4 = m.scrollChildIntoView('low', { block: 'nearest', inline: 'nearest' });
  assert.equal(r4.changed, false);
  assert.equal(r4.deltaY, 0);
  assert.equal(m.scrollTop, 650);

  // Boolean false -> block end.
  const m2 = makeModel(0, 0);
  m2.registerChild('low', { localX: 100, localY: 900, width: 60, height: 50 });
  const r5 = m2.scrollChildIntoView('low', false);
  assert.equal(r5.block, 'end');
  assert.equal(m2.scrollTop, 650);

  // Unknown child and bad alignment throw without moving the scroller.
  assert.throws(() => m.scrollChildIntoView('missing'), /unknown childKey/);
  const beforeTop = m.scrollTop;
  assert.throws(() => m.scrollChildIntoView('low', { block: 'middle' }), RangeError);
  assert.equal(m.scrollTop, beforeTop, 'validation happens before any setScroll');
});

test('M902 SIV model: scroll-margin and tall targets through the child helper', () => {
  const m = makeModel();
  m.registerChild('card', { localX: 0, localY: 900, width: 50, height: 50 });
  // block start with a 60px top margin (fixed header): scrolls 60px past the card top.
  const r = m.scrollChildIntoView('card', { block: 'start', scrollMarginBlock: { start: 60 } });
  assert.equal(r.scrollTop, 840);
  assert.equal(m.scrollTop, 840);

  // Tall child (500 tall > 300 window), nearest from above -> align start.
  const m2 = makeModel(1200, 0);
  m2.registerChild('tall', { localX: 0, localY: 0, width: 50, height: 500 });
  const r2 = m2.scrollChildIntoView('tall', { block: 'nearest', inline: 'nearest' });
  assert.equal(r2.scrollTop, 0);
  assert.equal(m2.scrollTop, 0);
});

test('M902 SIV rect: explicit content-local rect, clamping, and coordinator delegation', () => {
  const m = makeModel();
  const r = m.scrollIntoViewRect(
    { x: 500, y: 1800, width: 100, height: 100 },
    { block: 'start', inline: 'start' },
  );
  assert.equal(r.scrollLeft, 500);
  assert.equal(r.scrollTop, 1700, 'start target past max clamps to maxScrollTop');
  assert.equal(m.scrollLeft, 500);
  assert.equal(m.scrollTop, 1700);

  // localX/localY spelling is accepted for content-local rects.
  const r2 = m.scrollIntoViewRect({ localX: 0, localY: 0, width: 50, height: 50 }, true);
  assert.equal(r2.scrollTop, 0);
  assert.equal(m.scrollTop, 0);

  // Pure computation does not move the scroller.
  const m3 = makeModel(100, 100);
  const computed = computeScrollIntoViewTarget(m3, { x: 0, y: 900, width: 50, height: 50 }, { block: 'start' });
  assert.equal(computed.scrollTop, 900);
  assert.equal(m3.scrollTop, 100, 'computeScrollIntoViewTarget is pure');

  // Coordinator delegates to the model.
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 300 },
    contentSize: { w: 1000, h: 2000 },
  });
  coord.registerChild('c', { localX: 0, localY: 900, width: 50, height: 50 });
  const rc = coord.scrollChildIntoView('c', { block: 'end' });
  assert.equal(rc.scrollTop, 650);
  assert.equal(coord.scrollTop, 650);
});
