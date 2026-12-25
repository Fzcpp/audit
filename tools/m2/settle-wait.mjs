// M301 A1: snapshot settle wait for finite/infinite animations.
// Evaluated in-page by remote-worker.mjs before each snapshot.
// Finite animations (iterations !== Infinity) are awaited to
// `finished` (+ double rAF), bounded by one shared deadline; infinite
// ones are seeked to a fixed phase anchor and paused only for the
// snapshot read, then resumed (see seekInfiniteInPage). The settle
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
export function seekInfiniteInPage() {
  // Seek every running infinite animation to a fixed phase anchor
  // (currentTime = 0 modulo its iteration duration), then pause.
  // Every arm then reads rects from the SAME phase, so a float
  // keyframe reads identically across native/native-again/bridge.
  // The stashed list lets resumeInfiniteInPage restore play; the
  // phase offset is intentionally NOT restored (next steps re-seek
  // to the same anchor, so the offset can never drift the read).
  // RESIDUAL (measured, run2): seeking currentTime=0 does not apply
  // synchronously — the compositor still paints the pre-seek frame,
  // so rects differ by one frame-tick (Δ0.08px vs Δ0.05px baseline).
  // A double-rAF after the seek would flush it, but the seek+pause
  // already costs a frame per snapshot and the remaining wobble is
  // sub-0.1px phase noise, not behaviour; closing it fully needs a
  // rendering-flush decision (B-item territory) rather than more
  // waiting. Kept honest in the report, never widened away here.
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
  return seeked.length;
}
