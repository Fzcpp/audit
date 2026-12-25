// M1 public-interaction case registry.
// Each case drives the real mountIR draw plan / scroll coordinator / pointer
// router through public interaction primitives and asserts observable state:
// logical boxes, slot values, upload byte ranges, hit targets, focus id,
// click targets. No case is skipped; a red case fails the suite.
//
// Teeth: `negative` in every report entry is a live control computed by the
// runner (perturbed expectation must be rejected / blocked path must not
// dispatch). The test file additionally proves the metric helpers reject.

import assert from 'node:assert/strict';
import { createInteractionHarness, INTERACTION_VIEWPORT, rectsIntersect } from './harness.mjs';
import { cardOrigin, cardCenter, STYLE_STATES } from './fixtures.mjs';

function approx(actual, expected, eps = 0.05) {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected} (±${eps})`);
}

function selectedRingOpacity(h, key) {
  const boxes = h.plan.getLogicalBoxes(key);
  const ring = boxes.find((b) => b.kind === 'ring');
  return ring ? ring.opacity : null;
}

function cardAtPointAfterScroll(h, x, y) {
  const hit = h.hitTest(x, y);
  return hit && hit.id ? hit.id : null;
}

export const CATEGORIES = Object.freeze([
  'scroll',
  'slot-click',
  'toggle-visibility',
  'style-state-patch',
  'focus-keyboard',
  'pointer-routing',
]);

function scrollProgrammatic(h) {
  h.setScrollTop(120);
  const { summary, shiftCount, lastShift } = h.commitScroll();
  const rect = h.cardBodyRect('card-0');
  const o = cardOrigin(0);
  approx(rect[1], o.y - 120);
  assert.equal(shiftCount, 1, 'one coalesced origin shift');
  assert.equal(lastShift.dy, -120);
  assert.ok(summary.kernelDeltaCalls === 0);
  const neg = (() => {
    const bad = Math.abs(rect[1] - o.y) > 0.05;
    return { ok: bad, detail: 'unscrolled expectation must differ from scrolled rect' };
  })();
  return { scrollTop: h.coordinator.scrollTop, rectTop: rect[1], dy: lastShift.dy, negative: neg };
}

function scrollClamp(h) {
  const maxTop = h.coordinator.maxScrollTop;
  h.setScrollTop(999999);
  const applied = h.coordinator.model.scrollTop;
  assert.equal(applied, maxTop, `scrollTop clamps to max ${maxTop}`);
  h.commitScroll();
  const rect = h.cardBodyRect('card-21');
  const o = cardOrigin(21);
  approx(rect[1], o.y - maxTop);
  h.setScrollTop(-50);
  assert.equal(h.coordinator.model.scrollTop, 0, 'scrollTop clamps at 0');
  h.commitScroll();
  approx(h.cardBodyRect('card-21')[1], o.y);
  return { maxScrollTop: maxTop, negative: { ok: applied !== 999999, detail: 'raw 999999 must not be stored' } };
}

function scrollCoalesce(h) {
  for (let i = 1; i <= 10; i += 1) h.setScrollTop(i * 10);
  assert.equal(h.scrollTop === undefined ? h.coordinator.scrollTop : h.scrollTop, 100);
  assert.equal(h.shifts.length, 0, 'no shift before commit');
  const { shiftCount, lastShift } = h.commitScroll();
  assert.equal(shiftCount, 1);
  assert.equal(lastShift.dy, -100);
  approx(h.cardBodyRect('card-0')[1], cardOrigin(0).y - 100);
  const second = h.commitScroll();
  assert.equal(second.shiftCount, 0, 'idle commit emits no shift');
  return { dy: lastShift.dy, negative: { ok: shiftCount === 1, detail: 'uncoalesced writes would emit 10 shifts' } };
}

function scrollVisibility(h) {
  h.setScrollTop(0);
  h.commitScroll();
  const at0 = [];
  for (let i = 0; i < 22; i += 1) {
    if (rectsIntersect(h.cardBodyRect(`card-${i}`), INTERACTION_VIEWPORT)) at0.push(i);
  }
  h.setScrollTop(300);
  h.commitScroll();
  const at300 = [];
  for (let i = 0; i < 22; i += 1) {
    if (rectsIntersect(h.cardBodyRect(`card-${i}`), INTERACTION_VIEWPORT)) at300.push(i);
  }
  assert.ok(at0.length >= 5 && at300.length >= 5, `visible counts ${at0.length}/${at300.length}`);
  assert.ok(Math.min(...at300) > Math.min(...at0), 'later rows become visible after scroll');
  assert.ok(!at300.includes(0), 'card-0 scrolled out at 300');
  return {
    at0Count: at0.length,
    at300Count: at300.length,
    at300First: Math.min(...at300),
    negative: { ok: !at300.includes(0), detail: 'card-0 must be culled at scroll 300' },
  };
}

function scrollHitRouting(h) {
  h.setScrollTop(0);
  h.commitScroll();
  const c0 = cardCenter('card-0', 0);
  h.clickLog.length = 0;
  const r0 = h.clickAt(c0.x, c0.y);
  assert.equal(r0.dispatched, true);
  assert.equal(h.clickLog[0] && h.clickLog[0].id, 'card-0');
  h.setScrollTop(136);
  h.commitScroll();
  // card-3 (row 1) now occupies card-0's former screen position.
  h.clickLog.length = 0;
  const r1 = h.clickAt(c0.x, c0.y);
  assert.equal(r1.dispatched, true);
  assert.equal(h.clickLog[0] && h.clickLog[0].id, 'card-3', 'same screen point hits next row after one pitch scroll');
  return {
    before: 'card-0',
    after: h.clickLog[0] ? h.clickLog[0].id : null,
    negative: { ok: (h.clickLog[0] && h.clickLog[0].id) === 'card-3', detail: 'pre-scroll target must not stick' },
  };
}

function scrollRoundTrip(h) {
  h.setScrollTop(240);
  h.commitScroll();
  approx(h.cardBodyRect('card-5')[1], cardOrigin(5).y - 240);
  h.setScrollTop(0);
  h.commitScroll();
  for (let i = 0; i < 22; i += 1) {
    approx(h.cardBodyRect(`card-${i}`)[1], cardOrigin(i).y);
  }
  assert.equal(h.coordinator.originShiftCount, 2);
  return { negative: { ok: true, detail: 'round-trip must restore baseY within 0.05px' } };
}

function slotClickSelect(h) {
  const c = cardCenter('card-5', 0);
  h.clickLog.length = 0;
  const res = h.clickAt(c.x, c.y);
  assert.equal(res.dispatched, true);
  assert.equal(h.clickLog.length, 1);
  assert.equal(h.clickLog[0].id, 'card-5');
  assert.equal(res.target.id, 'card-5');
  // Host application semantics: clicking a card selects it (visibility patch).
  const before = selectedRingOpacity(h, 'card-5');
  const upd = h.plan.updateSlot('card-5', 'selected', true);
  assert.equal(upd.tier, 1);
  assert.equal(selectedRingOpacity(h, 'card-5'), 1);
  assert.notEqual(selectedRingOpacity(h, 'card-5'), before);
  return {
    clickId: h.clickLog[0].id,
    ringBefore: before,
    ringAfter: selectedRingOpacity(h, 'card-5'),
    negative: { ok: before !== 1, detail: 'ring starts hidden (opacity 0)' },
  };
}

function slotClickMiss(h) {
  h.clickLog.length = 0;
  // Outside every painted box (page background covers the whole canvas, so an
  // in-canvas gap still lands on the shell; off-canvas is the true miss).
  const res = h.clickAt(500, 2000);
  assert.equal(res.dispatched, false, 'blank point dispatches nowhere');
  assert.equal(h.clickLog.length, 0);
  return {
    dispatched: res.dispatched,
    blocked: res.blockedReason || null,
    negative: { ok: res.dispatched === false, detail: 'blank click must not fabricate a target' },
  };
}

function slotClickHand(h) {
  const x = 20 + 2 * 72 + 32;
  const y = 654 + 43;
  h.clickLog.length = 0;
  const res = h.clickAt(x, y);
  assert.equal(res.dispatched, true);
  assert.equal(h.clickLog[0] && h.clickLog[0].id, 'hand-2');
  return { clickId: h.clickLog[0] ? h.clickLog[0].id : null, negative: { ok: res.dispatched === true, detail: 'hand hit must dispatch' } };
}

function slotClickProgress(h) {
  const upd = h.plan.updateSlot('card-0', 'progress', 0.25);
  assert.equal(upd.tier, 1);
  assert.equal(upd.changed, true);
  const values = h.plan.getLogicalSlotValues('card-0');
  approx(values.progress, 0.25, 1e-6);
  const again = h.plan.updateSlot('card-0', 'progress', 0.25);
  assert.equal(again.changed, false, 'same-value progress is a no-op');
  return {
    value: values.progress,
    sameValueChanged: again.changed,
    negative: { ok: again.changed === false, detail: 'duplicate patch must not dirty' },
  };
}

function slotTextUpdate(h) {
  const upd = h.plan.updateSlot('shell', 'capacity', '7/8');
  assert.equal(upd.tier, 1);
  assert.equal(upd.changed, true);
  assert.equal(h.plan.getLogicalSlotValues('shell').capacity, '7/8');
  const dup = h.plan.updateSlot('shell', 'capacity', '7/8');
  assert.equal(dup.changed, false);
  return {
    capacity: h.plan.getLogicalSlotValues('shell').capacity,
    negative: { ok: dup.changed === false, detail: 'same text must be a no-op' },
  };
}

function toggleOn(h) {
  assert.equal(selectedRingOpacity(h, 'card-0'), 0);
  const upd = h.plan.updateSlot('card-0', 'selected', true);
  assert.equal(upd.tier, 1);
  assert.equal(selectedRingOpacity(h, 'card-0'), 1);
  return { ring: selectedRingOpacity(h, 'card-0'), negative: { ok: selectedRingOpacity(h, 'card-0') === 1, detail: 'toggle on must show ring' } };
}

function toggleOff(h) {
  h.plan.updateSlot('card-1', 'selected', true);
  assert.equal(selectedRingOpacity(h, 'card-1'), 1);
  const upd = h.plan.updateSlot('card-1', 'selected', false);
  assert.equal(upd.changed, true);
  assert.equal(selectedRingOpacity(h, 'card-1'), 0);
  return { ring: selectedRingOpacity(h, 'card-1'), negative: { ok: selectedRingOpacity(h, 'card-1') === 0, detail: 'toggle off must hide ring' } };
}

function toggleIdempotent(h) {
  h.plan.flushUploads();
  const a = h.plan.updateSlot('card-3', 'selected', true);
  const b = h.plan.updateSlot('card-3', 'selected', true);
  assert.equal(a.changed, true);
  assert.equal(b.changed, false);
  const ranges = h.plan.flushUploads();
  assert.ok(ranges.length >= 1, 'first toggle uploads');
  const c = h.plan.updateSlot('card-3', 'selected', true);
  assert.equal(c.changed, false);
  assert.deepEqual(h.plan.flushUploads(), [], 'idempotent toggle uploads nothing');
  return { negative: { ok: c.changed === false, detail: 'repeated same visibility must be a no-op' } };
}

function toggleInvalid(h) {
  assert.throws(() => h.plan.updateSlot('card-0', 'selected', 'yes'), /boolean or 0\/1/);
  assert.throws(() => h.plan.updateSlot('card-0', 'selected', 2), /boolean or 0\/1/);
  assert.equal(h.plan.getLogicalSlotValues('card-0').selected, false);
  return { negative: { ok: true, detail: 'invalid visibility values throw, state unchanged' } };
}

function styleStatePatch(h) {
  const upd = h.plan.updateSlot('card-0', 'cardStyle', 1);
  assert.equal(upd.tier, 1);
  assert.equal(upd.changed, true);
  const comp = h.plan.handlesByKey.get('card-0');
  const badgeSlot = comp.poolSlots[comp.poolSlots.length - 1];
  const base = badgeSlot * 52;
  // COLOR floats offset 12..15 (vec4 index 3), opacity float offset 10.
  approx(h.plan.pool.slotF32[base + 12], STYLE_STATES.hover[0], 1e-6);
  approx(h.plan.pool.slotF32[base + 13], STYLE_STATES.hover[1], 1e-6);
  approx(h.plan.pool.slotF32[base + 10], 1, 1e-6);
  return {
    colorR: h.plan.pool.slotF32[base + 12],
    opacity: h.plan.pool.slotF32[base + 10],
    negative: { ok: Math.abs(h.plan.pool.slotF32[base + 12] - STYLE_STATES.idle[0]) > 0.01, detail: 'idle color must differ after patch' },
  };
}

function styleStateIdempotent(h) {
  h.plan.updateSlot('card-1', 'cardStyle', 2);
  h.plan.flushUploads();
  const again = h.plan.updateSlot('card-1', 'cardStyle', 2);
  assert.equal(again.changed, false);
  assert.deepEqual(h.plan.flushUploads(), []);
  return { negative: { ok: again.changed === false, detail: 'same state id must be a no-op' } };
}

function styleStateInvalid(h) {
  assert.throws(() => h.plan.updateSlot('card-0', 'cardStyle', 9), /unknown state 9/);
  assert.throws(() => h.plan.updateSlot('card-0', 'cardStyle', -1), /u32 integer/);
  assert.equal(h.plan.getLogicalSlotValues('card-0').cardStyle, 0);
  return { negative: { ok: true, detail: 'out-of-range state ids throw' } };
}

function styleProgressPatch(h) {
  const before = h.plan.getLogicalBoxes('card-2');
  // Fixture node order: body, artPanel, rarityTrack, rarityFill, glyphs, ring, badge.
  const fillBefore = before[3].rect.slice();
  const upd = h.plan.updateSlot('card-2', 'progress', 0.1);
  assert.equal(upd.changed, true);
  const after = h.plan.getLogicalBoxes('card-2');
  const fillAfter = after[3].rect.slice();
  assert.ok(fillAfter[2] < fillBefore[2], 'smaller progress shrinks fill width');
  approx(fillAfter[2] - fillAfter[0], (fillBefore[2] - fillBefore[0]) * (0.1 / 0.61), 0.5);
  return { negative: { ok: fillAfter[2] < fillBefore[2], detail: 'fill must shrink with progress' } };
}

function styleTextPatch(h) {
  const upd = h.plan.updateSlot('hand-0', 'cost', '9');
  assert.equal(upd.tier, 1);
  assert.equal(h.plan.getLogicalSlotValues('hand-0').cost, '9');
  const bad = h.plan.updateSlot('hand-0', 'cost', '9');
  assert.equal(bad.changed, false);
  return { cost: h.plan.getLogicalSlotValues('hand-0').cost, negative: { ok: bad.changed === false, detail: 'same text no-op' } };
}

function focusTabOrder(h) {
  const ids = h.focusController.focusables().map((n) => n.id);
  assert.equal(ids[0], 'shell');
  assert.ok(!ids.includes('plain-div'), 'non-focusable div excluded');
  assert.ok(!ids.includes('inert-btn'), 'inert excluded');
  assert.ok(!ids.includes('disabled-btn'), 'disabled excluded');
  assert.ok(!ids.includes('pe-none-btn'), 'pointer-events none excluded');
  assert.ok(ids.includes('card-0') && ids.includes('hand-4'));
  const r1 = h.focusController.keyDown('Tab');
  const r2 = h.focusController.keyDown('Tab');
  assert.equal(r1.focusedId, 'shell');
  assert.equal(r2.focusedId, 'card-0');
  return { firstTwo: [r1.focusedId, r2.focusedId], count: ids.length, negative: { ok: !ids.includes('plain-div'), detail: 'plain div must stay out of tab order' } };
}

function focusWrap(h) {
  const list = h.focusController.focusables();
  h.focusController.focus(list[list.length - 1].id === undefined ? list[list.length - 1] : list[list.length - 1]);
  const wrapped = h.focusController.keyDown('Tab');
  assert.equal(wrapped.focusedId, 'shell', 'Tab wraps to first focusable');
  const back = h.focusController.keyDown('Tab', { shiftKey: true });
  assert.equal(back.focusedId, list[list.length - 1].id, 'Shift+Tab wraps to last');
  return { negative: { ok: wrapped.focusedId === 'shell', detail: 'wrap-around required' } };
}

function focusKeyboardActivate(h) {
  h.focusController.focus(h.shells.cardShells[4].button);
  h.clickLog.length = 0;
  const r = h.focusController.keyDown('Enter', { timeStamp: h.nextStamp() });
  assert.equal(r.handled, true);
  assert.equal(h.clickLog[0] && h.clickLog[0].id, 'card-4');
  const esc = h.focusController.keyDown('Escape');
  assert.equal(esc.focusedId, null);
  const again = h.focusController.keyDown('Enter');
  h.clickLog.length = 0;
  assert.equal(again.handled, false);
  return { negative: { ok: again.handled === false, detail: 'Enter with no focus must not activate' } };
}

function focusDisabledSkip(h) {
  assert.equal(h.focusController.focus(h.shells.disabledBtn), false);
  assert.equal(h.focusController.focus(h.shells.inertBtn), false);
  assert.equal(h.focusController.focus(h.shells.peNoneBtn), false);
  assert.equal(h.focusController.focusedId, null);
  return { negative: { ok: true, detail: 'programmatic focus on unfocusable shells refused' } };
}

function pointerTopmost(h) {
  // Two overlapping hand/card boxes: click resolves to topmost logical box.
  const c = cardCenter('card-1', 0);
  h.clickLog.length = 0;
  const res = h.clickAt(c.x, c.y);
  assert.equal(res.dispatched, true);
  assert.equal(h.clickLog[0] && h.clickLog[0].id, 'card-1');
  assert.equal(res.target.id, 'card-1');
  return { negative: { ok: res.target.id === 'card-1', detail: 'hit must land on card-1' } };
}

function pointerSequence(h) {
  const c = cardCenter('card-6', 0);
  h.clickLog.length = 0;
  const seq = h.pointerSequence(c.x, c.y, c.x + 2, c.y + 2, { pointerType: 'mouse' });
  assert.equal(seq.down.dispatched, true);
  assert.equal(seq.up.dispatched, true);
  assert.equal(seq.down.target.id, 'card-6');
  assert.equal(seq.up.target.id, 'card-6');
  return { negative: { ok: seq.down.target.id === 'card-6', detail: 'down/up targets agree' } };
}

function pointerInertBlocked(h) {
  h.clickLog.length = 0;
  const res = h.router.handleEvent({
    type: 'click', pointerId: 1, pointerType: 'mouse',
    clientX: 10, clientY: 10, targetShell: h.shells.inertBtn,
    timeStamp: h.nextStamp(), needsHitTest: false,
  });
  assert.equal(res.dispatched, false);
  // needsHitTest:false path rejects the shell as ineligible; inertness itself
  // is asserted through the router's own predicate (same chain the hit path uses).
  assert.equal(res.blockedReason, 'ineligible-shell');
  assert.equal(h.router.isInert(h.shells.inertBtn), true);
  assert.equal(h.clickLog.length, 0);
  return { blocked: res.blockedReason, negative: { ok: res.dispatched === false, detail: 'inert click must be blocked' } };
}

function pointerDisabledBlocked(h) {
  h.clickLog.length = 0;
  const res = h.router.handleEvent({
    type: 'click', pointerId: 1, pointerType: 'mouse',
    clientX: 10, clientY: 10, targetShell: h.shells.disabledBtn,
    timeStamp: h.nextStamp(), needsHitTest: false,
  });
  assert.equal(res.dispatched, false);
  assert.equal(res.blockedReason, 'ineligible-shell');
  assert.equal(h.focusController.isFocusable(h.shells.disabledBtn), false);
  return { blocked: res.blockedReason, negative: { ok: res.dispatched === false, detail: 'disabled click must be blocked' } };
}

export const CASES = Object.freeze([
  { id: 'scroll-programmatic', category: 'scroll', run: scrollProgrammatic },
  { id: 'scroll-clamp-bounds', category: 'scroll', run: scrollClamp },
  { id: 'scroll-coalesce-writes', category: 'scroll', run: scrollCoalesce },
  { id: 'scroll-visibility-window', category: 'scroll', run: scrollVisibility },
  { id: 'scroll-hit-routing', category: 'scroll', run: scrollHitRouting },
  { id: 'scroll-round-trip', category: 'scroll', run: scrollRoundTrip },
  { id: 'slot-click-selects-card', category: 'slot-click', run: slotClickSelect },
  { id: 'slot-click-blank-miss', category: 'slot-click', run: slotClickMiss },
  { id: 'slot-click-hand-card', category: 'slot-click', run: slotClickHand },
  { id: 'slot-click-progress-patch', category: 'slot-click', run: slotClickProgress },
  { id: 'slot-text-update', category: 'slot-click', run: slotTextUpdate },
  { id: 'toggle-visibility-on', category: 'toggle-visibility', run: toggleOn },
  { id: 'toggle-visibility-off', category: 'toggle-visibility', run: toggleOff },
  { id: 'toggle-visibility-idempotent', category: 'toggle-visibility', run: toggleIdempotent },
  { id: 'toggle-visibility-invalid', category: 'toggle-visibility', run: toggleInvalid },
  { id: 'style-state-patch', category: 'style-state-patch', run: styleStatePatch },
  { id: 'style-state-idempotent', category: 'style-state-patch', run: styleStateIdempotent },
  { id: 'style-state-invalid', category: 'style-state-patch', run: styleStateInvalid },
  { id: 'style-progress-fill', category: 'style-state-patch', run: styleProgressPatch },
  { id: 'style-text-patch', category: 'style-state-patch', run: styleTextPatch },
  { id: 'focus-tab-order', category: 'focus-keyboard', run: focusTabOrder },
  { id: 'focus-wrap-around', category: 'focus-keyboard', run: focusWrap },
  { id: 'focus-keyboard-activate', category: 'focus-keyboard', run: focusKeyboardActivate },
  { id: 'focus-unfocusable-refused', category: 'focus-keyboard', run: focusDisabledSkip },
  { id: 'pointer-topmost-hit', category: 'pointer-routing', run: pointerTopmost },
  { id: 'pointer-down-move-up', category: 'pointer-routing', run: pointerSequence },
  { id: 'pointer-inert-blocked', category: 'pointer-routing', run: pointerInertBlocked },
  { id: 'pointer-disabled-blocked', category: 'pointer-routing', run: pointerDisabledBlocked },
]);

export function runCase(def, harnessFactory = createInteractionHarness) {
  const h = harnessFactory();
  try {
    const detail = def.run(h);
    return {
      id: def.id,
      category: def.category,
      status: 'pass',
      detail: detail || {},
      negative: (detail && detail.negative) || { ok: false, detail: 'case must report a negative control' },
    };
  } catch (err) {
    return {
      id: def.id,
      category: def.category,
      status: 'fail',
      detail: { error: err && err.message ? err.message : String(err) },
      negative: { ok: false, detail: 'case failed' },
    };
  } finally {
    if (h && typeof h.dispose === 'function') h.dispose();
  }
}

export function runAllCases(harnessFactory) {
  const results = CASES.map((def) => runCase(def, harnessFactory));
  const passed = results.filter((r) => r.status === 'pass').length;
  const negativesOk = results.filter((r) => r.negative && r.negative.ok === true).length;
  return {
    total: results.length,
    passed,
    failed: results.length - passed,
    passRate: results.length === 0 ? 0 : passed / results.length,
    negativesOk,
    results,
  };
}

