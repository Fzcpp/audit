import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ACTIVE_FRAME_BUDGET,
  ANIM_FOLLOW_MAX_FRAMES,
  AuditOverlay,
  hasRunningFiniteAnimations,
  shouldRunActiveFrame,
} from '../../tools/browser-adapter/runtime/overlay.mjs';

const fakeAnim = (playState, iterations) => ({
  playState,
  effect: { getComputedTiming: () => ({ iterations }) },
});

test('覆盖层抗饥饿：hasRunningFiniteAnimations 只认未完成且非无限循环的动画', () => {
  assert.equal(hasRunningFiniteAnimations(null), false);
  assert.equal(hasRunningFiniteAnimations({}), false);
  assert.equal(hasRunningFiniteAnimations({ getAnimations() { throw new Error('unsupported'); } }), false);

  const docOf = (list) => ({ getAnimations: () => list });
  assert.equal(hasRunningFiniteAnimations(docOf([fakeAnim('running', Infinity)])), false, 'infinite 动画不得让覆盖层永不休眠');
  assert.equal(hasRunningFiniteAnimations(docOf([fakeAnim('finished', 1)])), false, 'finished 动画已结束不算运行中');
  assert.equal(hasRunningFiniteAnimations(docOf([fakeAnim('idle', 1)])), false, 'idle 动画不算运行中');
  assert.equal(hasRunningFiniteAnimations(docOf([fakeAnim('finished', 1), fakeAnim('running', 1)])), true, '入场有限动画 running 时必须继续跟帧');

  let optsSeen = null;
  const subtreeDoc = {
    getAnimations(opts) { optsSeen = opts; return [fakeAnim('running', 1)]; },
  };
  assert.equal(hasRunningFiniteAnimations(subtreeDoc), true);
  assert.deepEqual(optsSeen, { subtree: true }, '优先带 subtree:true 覆盖子树入场动画');
});

test('覆盖层抗饥饿：shouldRunActiveFrame 在墙钟 activeUntil 过期但帧预算仍在时继续画', () => {
  assert.equal(shouldRunActiveFrame({ dirty: false, nowMs: 10000, activeUntilMs: 2000, activeFramesRemaining: 50, hasFiniteAnimations: false }), true,
    '主线程被阻塞超过 activeUntil 后 rAF 才恢复，帧预算未扣减前绝不能直接休眠在空帧上');
  assert.equal(shouldRunActiveFrame({ dirty: false, nowMs: 10000, activeUntilMs: 2000, activeFramesRemaining: 0, hasFiniteAnimations: false }), false,
    '墙钟与帧预算都耗尽且无动画时必须休眠');
  assert.equal(shouldRunActiveFrame({ dirty: false, nowMs: 10000, activeUntilMs: 2000, activeFramesRemaining: 0, animFollowFramesRemaining: 100, hasFiniteAnimations: true }), true,
    '有限入场动画仍在跑时继续跟帧直到动画落定');
  assert.equal(shouldRunActiveFrame({ dirty: false, nowMs: 10000, activeUntilMs: 2000, activeFramesRemaining: 0, animFollowFramesRemaining: 0, hasFiniteAnimations: true }), false,
    '动画跟帧预算封顶后必须允许休眠，防永不休眠');
  assert.equal(shouldRunActiveFrame({ dirty: true, nowMs: 10000, activeUntilMs: 2000, activeFramesRemaining: 0, hasFiniteAnimations: false }), true);
});

test('覆盖层抗饥饿：scheduleFrame 实际跑 rAF 回调才扣减帧预算，可跨饥饿期恢复出非空帧', () => {
  const queue = [];
  const doc = { getAnimations: () => [] };
  const ov = Object.create(AuditOverlay.prototype);
  ov.doc = doc;
  ov.view = { requestAnimationFrame: (cb) => { queue.push(cb); return queue.length; } };
  ov.dirty = false;
  ov.rafId = 0;
  ov.activeUntil = Date.now() + 10;
  ov.activeFramesRemaining = 3;
  ov.animFollowFramesRemaining = 10;
  ov.drawn = 0;
  ov.snapshotAndDraw = () => { ov.drawn += 1; };

  ov.scheduleFrame();
  assert.equal(queue.length, 1);

  const savedNow = Date.now;
  try {
    Date.now = () => savedNow() + 5000;
    while (queue.length) queue.shift()();
  } finally {
    Date.now = savedNow;
  }

  assert.equal(ov.drawn, 3, 'activeUntil 早已过期，仍必须按剩余 3 帧预算把空帧重画至落定后再休眠');
  assert.equal(ov.activeFramesRemaining, 0);
  assert.equal(ov.rafId, 0, '预算耗尽后必须释放 rAF 进入休眠');
  assert.equal(ACTIVE_FRAME_BUDGET > 0 && ANIM_FOLLOW_MAX_FRAMES >= ACTIVE_FRAME_BUDGET, true);
});

test('覆盖层唤醒：markDirty 为帧预算兜底补足，休眠后再唤醒也能跨阻塞画满若干帧', () => {
  const ov = Object.create(AuditOverlay.prototype);
  ov.dirty = false;
  ov.rafId = 0;
  ov.activeUntil = 0;
  ov.activeFramesRemaining = 0;
  ov.view = { requestAnimationFrame: () => 99 };
  ov.markDirty();
  assert.equal(ov.dirty, true);
  assert.ok(ov.activeFramesRemaining >= 12, 'markDirty 至少补 12 帧预算');
  assert.equal(ov.rafId, 99, '已休眠时 markDirty 必须重新注册 rAF');
});
