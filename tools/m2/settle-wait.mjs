// M301 A1: snapshot settle wait for finite/infinite animations.
// Evaluated in-page by remote-worker.mjs before each snapshot.
// Finite animations (iterations !== Infinity) are awaited to
// `finished` (+ double rAF), bounded by one shared deadline; infinite
// ones are seeked to a fixed phase anchor and paused only for the
// snapshot read, then resumed (see seekInfiniteInPage, which M310
// extended to wait for the pause commit + rendering frames before the
// read returns). The settle
// result reports `timedOut`/`timedOutCount` (M301-R1 P2-3) so the
// worker can LOG an internal deadline fallback — the outer
// withStepTimeout FAIL line alone cannot distinguish "settled" from
// "gave up silently". Pure payload: no imports, no closures over Node
// state — every helper is standalone-serializable.
export const SETTLE_WAIT_MS = 3500; // bump: previous 320ms fixed wait caught finite entrance tails mid-flight (fruit panel-in .32s / fade-up .62s)
// Outer race budget the worker hands page.evaluate: the in-page
// deadline (SETTLE_WAIT_MS) plus 500ms of evaluate/serialization
// slack. Keep this in step with SETTLE_WAIT_MS — the worker derives
// both its evaluate arg and its outer timeout from it.
export const SETTLE_EVALUATE_MS = SETTLE_WAIT_MS + 500;
export function settleWaitInPage(timeoutMs) {
  const limit = Number.isFinite(Number(timeoutMs)) ? Math.max(0, Math.min(10000, Number(timeoutMs))) : 3500;
  const deadline = Date.now() + limit;
  let timedOutCount = 0;
  const finitePending = () => {
    try {
      const anims = document.getAnimations ? document.getAnimations({ subtree: true }) : [];
      return (anims || []).filter((a) => a && a.effect && a.effect.getTiming().iterations !== Infinity && a.playState !== 'finished' && a.playState !== 'idle');
    } catch { return []; }
  };
  const waitFinite = () => {
    let finites;
    try { finites = finitePending(); } catch { return Promise.resolve(); }
    if (!finites.length) return Promise.resolve();
    let timer = null;
    const guard = new Promise((resolve) => {
      timer = setTimeout(() => { timedOutCount += 1; resolve(); }, Math.max(0, deadline - Date.now()));
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    return Promise.race([
      Promise.allSettled(finites.map((a) => a.finished.catch(() => {}))),
      guard,
    ]).then(() => {
      if (timer) clearTimeout(timer);
      // One extra pass: finishing one animation can start (or unhide)
      // another. Still bounded by the same shared deadline.
      let second;
      try { second = finitePending(); } catch { second = []; }
      if (!second.length || Date.now() >= deadline) return undefined;
      let timer2 = null;
      const guard2 = new Promise((resolve) => {
        timer2 = setTimeout(() => { timedOutCount += 1; resolve(); }, Math.max(0, deadline - Date.now()));
        if (timer2 && typeof timer2.unref === 'function') timer2.unref();
      });
      return Promise.race([
        Promise.allSettled(second.map((a) => a.finished.catch(() => {}))),
        guard2,
      ]).then(() => { if (timer2) clearTimeout(timer2); });
    });
  };
  const raf2 = () => new Promise((resolve) => {
    if (typeof requestAnimationFrame !== 'function') { setTimeout(resolve, 0); return; }
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
  return waitFinite().then(raf2).then(() => ({ settledAt: Date.now(), timedOut: timedOutCount > 0, timedOutCount }));
}
export function pauseInfiniteInPage() {
  // Freeze every running infinite animation at its CURRENT phase.
  // Animation objects are not serializable across page.evaluate, so
  // the list is stashed in-page (globalThis.__m2PausedInfinite) and
  // resumeInfiniteInPage reads the stash. NOTE: freezing in place
  // makes each arm's rects stable but NOT equal across arms (each
  // freezes at its own phase; sweep run1 measured Δ≈5px) — the
  // worker therefore uses seekInfiniteInPage, which anchors the
  // phase. This helper stays for single-arm frozen reads/tests.
  const paused = [];
  try {
    const anims = document.getAnimations ? document.getAnimations({ subtree: true }) : [];
    for (const a of anims || []) {
      try {
        if (a && a.effect && a.effect.getTiming().iterations === Infinity && a.playState === 'running') { a.pause(); paused.push(a); }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  globalThis.__m2PausedInfinite = paused;
  return paused.length;
}
export function resumeInfiniteInPage() {
  const paused = globalThis.__m2PausedInfinite || [];
  globalThis.__m2PausedInfinite = [];
  for (const a of paused) {
    try { if (a && a.playState === 'paused') a.play(); } catch { /* ignore */ }
  }
  return paused.length;
}
// M310: how many rAF frames seekInfiniteInPage keeps re-checking the
// paused state before reporting `pending` honestly. The seek+pause is
// only visible to a later layout/style read once the pending pause task
// commits (animation.ready) and a rendering opportunity has passed;
// M301's synchronous currentTime=0 + pause() left some arms reading the
// pre-commit transform (clash-royale #0/#13 .brand-crown rect.y 0.08px).
export const SEEK_MAX_FRAMES = 4;
// Upper bound on waiting for animation.ready inside the page.
export const SEEK_READY_MS = 2000;
export function seekInfiniteInPage(maxFrames, readyMs) {
  // Seek every running infinite animation to a fixed phase anchor
  // (currentTime = 0 modulo its iteration duration), pause it, and WAIT
  // until the pause has actually committed (ready resolves) and the
  // rendering opportunity ran (>= 2 rAF frames) before the snapshot read.
  // Every arm then reads rects from the SAME committed phase, so a float
  // keyframe reads identically across native/native-again/bridge.
  // M310 residual: M301 only set currentTime=0 + pause() and returned
  // synchronously; the pause task is asynchronous, so the next evaluate
  // could still read the pre-commit (ticking) transform — 0.08px on
  // clash .brand-crown. Re-anchoring to 0 after ready + frame checks
  // until every animation reports paused@0 closes that without any
  // geometry tolerance. Anything still uncommitted at the frame cap is
  // reported as `pending` (the worker logs it) instead of being hidden.
  const frameCap = Number.isFinite(Number(maxFrames)) ? Math.max(1, Math.min(8, Math.floor(Number(maxFrames)))) : 4;
  const readyBudget = Number.isFinite(Number(readyMs)) ? Math.max(0, Math.min(10000, Number(readyMs))) : 2000;
  const rafOrTimeout = () => new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(finish);
    timer = setTimeout(finish, 250);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  const waitReady = (a) => new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve(false); } }, readyBudget);
    if (timer && typeof timer.unref === 'function') timer.unref();
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    try {
      if (a && a.ready && typeof a.ready.then === 'function') a.ready.then(() => finish(true), () => finish(true));
      else finish(true);
    } catch { finish(false); }
  });
  const seeked = [];
  try {
    const anims = document.getAnimations ? document.getAnimations({ subtree: true }) : [];
    for (const a of anims || []) {
      try {
        if (!a || !a.effect) continue;
        const timing = a.effect.getTiming();
        if (timing.iterations === Infinity && a.playState === 'running') {
          a.currentTime = 0;
          a.pause();
          seeked.push(a);
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  globalThis.__m2PausedInfinite = seeked;
  if (!seeked.length) return Promise.resolve({ seeked: 0, committed: 0, frames: 0, pending: 0, ready: 0 });
  const ready = { count: 0 };
  const readiness = seeked.map((a) => waitReady(a).then((ok) => { if (ok) ready.count += 1; }));
  const settleFrames = (n) => rafOrTimeout().then(() => {
    let pending = 0;
    for (const a of seeked) {
      try {
        if (a.playState !== 'paused') { pending += 1; continue; }
        if (Number(a.currentTime) !== 0) {
          // Re-anchor once the pause committed at a stale time; the
          // next frame verifies whether it took.
          a.currentTime = 0;
          a.pause();
          pending += 1;
        }
      } catch { pending += 1; }
    }
    if (pending === 0 && n >= 2) return { seeked: seeked.length, committed: seeked.length, frames: n, pending: 0, ready: ready.count };
    if (n >= frameCap) return { seeked: seeked.length, committed: seeked.length - pending, frames: n, pending, ready: ready.count };
    return settleFrames(n + 1);
  });
  return Promise.all(readiness).then(() => settleFrames(1));
}
