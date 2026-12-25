import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  seekInfiniteInPage,
  resumeInfiniteInPage,
  SEEK_MAX_FRAMES,
  SEEK_READY_MS,
} from '../../tools/m2/settle-wait.mjs';
import {
  M2_GAMES,
  GAME_STEPS,
  LIVE_PROBE_FIELDS,
  GAME_IGNORED_DOM_REGIONS,
  getGameIgnoredDomRegions,
  ignoredDomRegionsMap,
  unionLiveProbeFields,
  assertValidSteps,
} from '../../tools/m2/trajectories.mjs';
import {
  normalizeNode,
  normalizeSnapshot,
  compareTraces,
  matchesIgnoredDomRegion,
} from '../../tools/m2/trace-normalize.mjs';
import {
  buildDualRunReport,
  compareGameTraces,
  liveFieldNames,
  renderMarkdownReport,
} from '../../tools/m2/compare.mjs';
import { resolveGamesRoot } from '../../tools/m2/run-m2-dual.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');

// ---------------------------------------------------------------------------
// M310 teeth:
//   1) clash-royale infinite float phase: seek must wait for the pending
//      pause to commit (animation.ready) + rendering frames and re-anchor
//      currentTime=0 before the snapshot read, reporting `pending`
//      honestly when it cannot (no geometry tolerance involved).
//   2) random-dice demo floater layer: per-game declared ignored DOM
//      region (#floaters child subtree only), disclosed in the report,
//      global live-field caliber unchanged, ignoreRects still false.
//   3) fruit-ninja / crossy-road / sheep-sheep trajectory selectors hit
//      real visible elements and steps execute.
// ---------------------------------------------------------------------------

function fakeAsyncAnimation({ iterations = Infinity, playState = 'running' } = {}) {
  const a = {
    playState,
    currentTime: 0,
    pauseCalls: 0,
    playCalls: 0,
    pendingPause: false,
    _resolveReady: null,
    effect: { getTiming: () => ({ iterations }) },
    pause() {
      this.pauseCalls += 1;
      this.pendingPause = true;
    },
    play() { this.playCalls += 1; this.playState = 'running'; },
  };
  a.ready = new Promise((resolve) => { a._resolveReady = resolve; });
  // commit() models the async pending-pause completion: playState flips
  // and currentTime lands at whatever phase the compositor held (which
  // may be stale / non-zero, requiring the re-anchor pass).
  a.commit = (atTime = 0) => {
    a.pendingPause = false;
    a.playState = 'paused';
    a.currentTime = atTime;
    a._resolveReady(a);
  };
  return a;
}

function fakePage(animations) {
  const rafQueue = [];
  const ctx = {
    document: { getAnimations: () => animations.slice() },
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (t) => clearTimeout(t),
    Promise,
    console,
  };
  ctx.globalThis = ctx;
  ctx.Date = Date;
  vm.createContext(ctx);
  const flushRaf = () => { while (rafQueue.length) { const cb = rafQueue.shift(); cb(); } };
  return { ctx, flushRaf };
}

async function pump(rounds, flushRaf, delayMs = 3) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    flushRaf();
    await new Promise((r) => setTimeout(r, delayMs));
  }
}

async function driveToResolution(promise, flushRaf, budgetMs = 2000) {
  let done = false;
  let value;
  let failure = null;
  promise.then((v) => { done = true; value = v; }, (e) => { done = true; failure = e; });
  const started = Date.now();
  while (!done && Date.now() - started < budgetMs) {
    await Promise.resolve();
    flushRaf();
    await new Promise((r) => setTimeout(r, 4));
  }
  if (failure) throw failure;
  if (!done) throw new Error(`seek did not resolve within ${budgetMs}ms`);
  return value;
}

// ---------------------------------------------------------------------------
// 1) seek commit teeth
// ---------------------------------------------------------------------------

test('M310 teeth: seek waits for the pause commit (ready) before resolving — sync old seek fails this', async () => {
  const crown = fakeAsyncAnimation({ iterations: Infinity });
  crown.currentTime = 1777;
  const { ctx, flushRaf } = fakePage([crown]);
  vm.runInContext(`globalThis.__seek = (${String(seekInfiniteInPage)});`, ctx);
  let resolved = false;
  let result = null;
  const p = ctx.__seek(4, 200).then((r) => { resolved = true; result = r; return r; });
  // Pump rendering frames + microtasks WITHOUT committing the pause.
  await pump(6, flushRaf);
  assert.equal(resolved, false, 'seek must NOT resolve while the pending pause is uncommitted');
  assert.equal(crown.pendingPause, true, 'pause was requested');
  assert.equal(crown.pauseCalls, 1, 'only one pause request issued');
  // Commit the pending pause at a stale phase (compositor tick): the
  // re-anchor pass must bring currentTime back to the 0 anchor.
  crown.commit(43);
  await pump(8, flushRaf);
  const res = await p;
  assert.equal(resolved, true);
  assert.equal(result, res);
  assert.equal(res.seeked, 1);
  assert.equal(res.pending, 0, 'committed animation is not reported pending');
  assert.equal(res.committed, 1);
  assert.equal(res.ready, 1, 'ready promise settlement counted');
  assert.ok(res.frames >= 2, `must wait at least 2 rendering frames after seek (got ${res.frames})`);
  assert.equal(crown.currentTime, 0, 'stale post-commit phase re-anchored to the 0 anchor');
  assert.equal(crown.playState, 'paused');
  // restore for the next step's run
  vm.runInContext(`globalThis.__resume = (${String(resumeInfiniteInPage)});`, ctx);
  assert.equal(ctx.__resume(), 1);
  assert.equal(crown.playState, 'running');
});

test('M310 teeth: uncommitted pause is reported as pending (never silently read at an arbitrary phase)', async () => {
  const stuck = fakeAsyncAnimation({ iterations: Infinity });
  // pause() only sets pendingPause; commit() is never called, so
  // playState never flips to paused. readyBudget fires false.
  const { ctx, flushRaf } = fakePage([stuck]);
  vm.runInContext(`globalThis.__seek = (${String(seekInfiniteInPage)});`, ctx);
  const p = ctx.__seek(3, 30);
  const res = await driveToResolution(p, flushRaf, 2000);
  assert.equal(res.seeked, 1);
  assert.equal(res.pending, 1, 'uncommitted phase must be surfaced as pending');
  assert.equal(res.committed, 0);
  assert.equal(res.ready, 0, 'ready budget expired honestly');
  assert.equal(res.frames, 3, 'frame cap reached');
  assert.equal(stuck.playState, 'running');
});

test('M310 teeth: seek touches only infinite running animations; finite ones keep their clock', async () => {
  const inf = fakeAsyncAnimation({ iterations: Infinity });
  inf.playState = 'running';
  const pausedInf = fakeAsyncAnimation({ iterations: Infinity, playState: 'paused' });
  const fin = fakeAsyncAnimation({ iterations: 1, playState: 'running' });
  fin.currentTime = 50;
  const { ctx, flushRaf } = fakePage([inf, pausedInf, fin]);
  vm.runInContext(`globalThis.__seek = (${String(seekInfiniteInPage)});`, ctx);
  const p = ctx.__seek(4, 50);
  await pump(2, flushRaf);
  inf.commit(0);
  const res = await driveToResolution(p, flushRaf);
  assert.equal(res.seeked, 1, 'only the running infinite animation is seeked+paused');
  assert.equal(inf.currentTime, 0);
  assert.equal(inf.playState, 'paused');
  assert.equal(pausedInf.pauseCalls, 0, 'already-paused infinite animations are left alone');
  assert.equal(fin.pauseCalls, 0, 'finite animations are never paused');
  assert.equal(fin.currentTime, 50, 'finite animations keep their own clock');
});

test('M310 teeth: seek resolves immediately when there is no running infinite animation', async () => {
  const fin = fakeAsyncAnimation({ iterations: 1, playState: 'running' });
  const { ctx } = fakePage([fin]);
  vm.runInContext(`globalThis.__seek = (${String(seekInfiniteInPage)});`, ctx);
  const res = await ctx.__seek();
  assert.equal(res.seeked, 0);
  assert.equal(res.pending, 0);
  assert.equal(res.frames, 0);
});

test('M310 teeth: seek helper stays standalone-serializable and exports its budgets', () => {
  const src = String(seekInfiniteInPage);
  assert.ok(!src.includes('require('), 'in-page helper must not require');
  assert.ok(src.startsWith('function seekInfiniteInPage') || src.startsWith('async function seekInfiniteInPage'));
  new vm.Script('(' + src.replace(/^function \w+/, 'function') + ')');
  assert.ok(SEEK_MAX_FRAMES >= 2, 'at least two rendering frames are awaited');
  assert.equal(typeof SEEK_READY_MS, 'number');
  assert.ok(SEEK_READY_MS > 0);
});

test('M310 teeth: worker awaits the seek commit and logs pending/FAIL honestly, in settle->seek->snapshot->resume order', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'remote-worker.mjs'), 'utf8');
  assert.ok(src.includes('withStepTimeout(page.evaluate(seekInfiniteInPage)'), 'seek is bounded by withStepTimeout');
  assert.ok(src.includes('seekResult.pending'), 'worker reads the pending count from the seek result');
  assert.ok(src.includes('seek PENDING'), 'uncommitted phase is logged, not silent');
  assert.ok(src.includes('rec.seekPending'), 'pending count is persisted on the step record');
  assert.ok(src.includes('seek FAIL'), 'seek failures are logged (degrade to raw read)');
  const settleAt = src.indexOf('page.evaluate(settleWaitInPage');
  const seekAt = src.indexOf('page.evaluate(seekInfiniteInPage', settleAt);
  const snapshotAt = src.indexOf('globalThis.__m2SnapshotFn(spec)', seekAt);
  const resumeAt = src.indexOf('page.evaluate(resumeInfiniteInPage', snapshotAt);
  assert.ok(settleAt > 0 && seekAt > settleAt && snapshotAt > seekAt && resumeAt > snapshotAt,
    'order must stay: settle -> seek (awaited) -> snapshot -> resume');
  assert.ok(!src.includes('pauseInfiniteInPage'), 'unused in-place pause import stays removed');
});

// ---------------------------------------------------------------------------
// 2) random-dice declared known-random DOM region
// ---------------------------------------------------------------------------

function regionTrace(gameId, arm, opts = {}) {
  const floaterText = opts.floaterText ?? '80';
  const floaterStyle = opts.floaterStyle ?? 'display: block; left: 113.2px; top: 227.8px;';
  const floaterRect = opts.floaterRect ?? { x: 108.18, y: 221.05, width: 10.01, height: 13.5 };
  const floatersRect = opts.floatersRect ?? { x: 0, y: 0, width: 390, height: 844 };
  const floatersId = opts.floatersId ?? 'floaters';
  const hudText = opts.hudText ?? '菜谱';
  const floaterCount = opts.floaterCount ?? 2;
  const floatersChildren = Array.from({ length: floaterCount }, (_, i) => ({
    node: 'element',
    tag: 'div',
    id: '',
    attrs: { class: i === 0 ? 'floater dmg' : 'floater', style: i === 0 ? floaterStyle : 'display: none;' },
    classTokens: i === 0 ? ['floater', 'dmg'] : ['floater'],
    rect: i === 0 ? floaterRect : { x: 0, y: 0, width: 0, height: 0 },
    children: [{ node: 'text', text: i === 0 ? floaterText : 'x' }],
  }));
  const snapshot = {
    root: {
      node: 'element', tag: 'body', id: '', attrs: {}, rect: { x: 0, y: 0, width: 390, height: 844 },
      children: [{
        node: 'element', tag: 'div', id: 'app', attrs: {}, rect: { x: 0, y: 0, width: 390, height: 844 },
        children: [
          { node: 'element', tag: 'canvas', id: 'stage', attrs: {}, rect: { x: 0, y: 0, width: 390, height: 844 }, children: [] },
          {
            node: 'element', tag: 'div', id: 'ui', attrs: {}, rect: { x: 0, y: 0, width: 390, height: 844 },
            children: [
              { node: 'element', tag: 'div', id: floatersId, attrs: { class: 'floaters' }, rect: floatersRect, children: floatersChildren },
              {
                node: 'element', tag: 'div', id: 'hud', attrs: {}, rect: { x: 0, y: 0, width: 390, height: 48 },
                children: [{ node: 'element', tag: 'button', id: 'hud-btn', attrs: {}, rect: { x: 10, y: 10, width: 30, height: 20 }, children: [{ node: 'text', text: hudText }] }],
              },
            ],
          },
        ],
      }],
    },
    screens: {},
    probes: { genericState: { visibility: { '#ui': { present: true, hidden: false, childCount: 3 }, '#stage': { present: true, hidden: false, childCount: 0 } }, uiChildren: 3, bodyClass: '' } },
  };
  return {
    gameId,
    arm,
    steps: [{ index: 0, name: 'title-stable', action: 'waitMs', ok: true, snapshot }],
    pageErrors: [],
    consoleErrors: [],
    bridgeStats: arm === 'bridge-guard' ? { setAttribute: { calls: 1, changed: 1, sameValue: 0 } } : null,
  };
}

const RANDOM_DICE_REGIONS = getGameIgnoredDomRegions('random-dice');

test('M310 teeth: ignored-region declaration is narrow — only random-dice #floaters child-subtree; live fields unchanged', () => {
  const map = ignoredDomRegionsMap(M2_GAMES);
  assert.deepEqual(Object.keys(map), ['random-dice'], 'only random-dice declares a known-random DOM region');
  assert.equal(map['random-dice'].length, 1);
  const r = map['random-dice'][0];
  assert.equal(r.selector, '#floaters');
  assert.equal(r.scope, 'child-subtree');
  assert.equal(r.label, 'random-demo-floaters');
  assert.ok(typeof r.reason === 'string' && r.reason.length > 20, 'reason must be explained in the report');
  for (const id of M2_GAMES) {
    if (id === 'random-dice') continue;
    assert.deepEqual(getGameIgnoredDomRegions(id), [], `${id} must not declare an ignored DOM region`);
  }
  assert.deepEqual(GAME_IGNORED_DOM_REGIONS['random-dice'], map['random-dice']);
  assert.throws(() => getGameIgnoredDomRegions('no-such-game'), /Unsupported M2 game/);
  assert.throws(() => ignoredDomRegionsMap(['no-such-game']), /Unsupported M2 game/);
  // Global live probe caliber is NOT widened by the ignored region.
  assert.deepEqual(LIVE_PROBE_FIELDS, { hudState: ['timeText'], battleState: ['timerText'] });
  assert.deepEqual(liveFieldNames(unionLiveProbeFields(M2_GAMES)), ['battleState.timerText', 'hudState.timeText']);
});

test('M310 teeth: random-dice floater differences match ONLY with the declared region; everything else still mismatches', () => {
  const regions = RANDOM_DICE_REGIONS;
  const a = regionTrace('random-dice', 'native', { floaterText: '80', floaterStyle: 'display: block; left: 113.2px; top: 227.8px;' });
  const b = regionTrace('random-dice', 'native-again', { floaterText: '36', floaterStyle: 'display: none; left: 195px; top: 427.8px;', floaterRect: { x: 180, y: 400, width: 18.29, height: 24.67 } });
  // Without the declaration the floater layer is a real mismatch.
  assert.equal(compareTraces(a, b, {}).matched, false, 'without the declared region the floater diff must still fail');
  // With the per-game declaration the random floater children are excluded.
  assert.equal(compareTraces(a, b, { ignoredDomRegions: regions }).matched, true);
  // The #floaters node itself stays compared (attrs/rect/id).
  const badContainerRect = regionTrace('random-dice', 'native-again', { floatersRect: { x: 1, y: 0, width: 390, height: 844 } });
  assert.equal(compareTraces(a, badContainerRect, { ignoredDomRegions: regions }).matched, false, 'container rect stays compared');
  const badContainerId = regionTrace('random-dice', 'native-again', { floatersId: 'floaters-renamed' });
  assert.equal(compareTraces(a, badContainerId, { ignoredDomRegions: regions }).matched, false, 'container id stays compared');
  // A structural change of the container (different child count) is
  // visible through ignoredChildCount and still fails.
  const badCount = regionTrace('random-dice', 'native-again', { floaterCount: 3 });
  assert.equal(compareTraces(a, badCount, { ignoredDomRegions: regions }).matched, false, 'container child count stays compared');
  // Any DOM outside #floaters stays compared (HUD text + geometry).
  const badHudText = regionTrace('random-dice', 'native-again', { hudText: '错误' });
  assert.equal(compareTraces(a, badHudText, { ignoredDomRegions: regions }).matched, false, 'non-ignored DOM text still compared');
  // Geometry caliber stays strict: the ignored region does not relax rects elsewhere.
  const badHudRect = regionTrace('random-dice', 'native-again');
  badHudRect.steps[0].snapshot.root.children[0].children[1].children[1].children[0].rect = { x: 11, y: 10, width: 30, height: 20 };
  assert.equal(compareTraces(a, badHudRect, { ignoredDomRegions: regions }).matched, false, 'rect differences outside the region still fail (ignoreRects=false)');
});

test('M310 teeth: ignored node keeps its own fields + explicit marker; selector matching is strict (#id / .class only)', () => {
  const node = {
    node: 'element', tag: 'div', id: 'floaters', attrs: { class: 'floaters' }, rect: { x: 0, y: 0, width: 390, height: 844 },
    children: [{ node: 'element', tag: 'div', id: '', attrs: { style: 'left: 1px' }, children: [{ node: 'text', text: '80' }] }],
  };
  const out = normalizeNode(node, { ignoredDomRegions: RANDOM_DICE_REGIONS });
  assert.deepEqual(out.children, [], 'child subtree dropped');
  assert.equal(out.ignoredRegion, 'random-demo-floaters');
  assert.equal(out.ignoredChildCount, 1);
  assert.equal(out.id, 'floaters');
  assert.deepEqual(out.rect, { x: 0, y: 0, width: 390, height: 844 });
  // No declaration: children kept.
  const plain = normalizeNode(node, {});
  assert.equal(plain.children.length, 1);
  assert.equal(plain.ignoredRegion, undefined);
  // normalizeSnapshot threads the option through.
  const snap = normalizeSnapshot({ root: node, screens: {} }, { ignoredDomRegions: RANDOM_DICE_REGIONS });
  assert.equal(snap.root.ignoredRegion, 'random-demo-floaters');
  assert.deepEqual(snap.root.children, []);
  // Strict selector shapes: anything but a bare #id or .class never matches.
  assert.equal(matchesIgnoredDomRegion(node, { selector: '#floaters' }), true);
  assert.equal(matchesIgnoredDomRegion(node, { selector: '#floaters > div' }), false, 'compound selector must not silently match');
  assert.equal(matchesIgnoredDomRegion(node, { selector: 'div#floaters' }), false);
  assert.equal(matchesIgnoredDomRegion(node, { selector: '' }), false);
  assert.equal(matchesIgnoredDomRegion(node, { selector: '.floaters' }), true, 'simple class selector is supported');
  assert.equal(matchesIgnoredDomRegion(node, { selector: '.other' }), false);
});

test('M310 teeth: compareGameTraces applies the region per game only (boxhead #floaters diff still fails)', () => {
  const rdN = regionTrace('random-dice', 'native', { floaterText: '80' });
  const rdA = regionTrace('random-dice', 'native-again', { floaterText: '36' });
  const rdB = regionTrace('random-dice', 'bridge-guard', { floaterText: '10' });
  const rd = compareGameTraces({ gameId: 'random-dice', native: rdN, nativeAgain: rdA, bridge: rdB });
  assert.equal(rd.nativeDeterministic, true, 'declared region makes the random floater layer comparable');
  assert.equal(rd.bridgeMatchesNative, true);
  assert.equal(rd.firstDivergentStep, null);
  // Explicit empty array disables the region (honored verbatim).
  const rdStrict = compareGameTraces({ gameId: 'random-dice', native: rdN, nativeAgain: rdA, bridge: rdB, ignoredDomRegions: [] });
  assert.equal(rdStrict.nativeDeterministic, false);
  assert.equal(rdStrict.bridgeMatchesNative, false);
  // Same shape under another game id must still fail: the region is per-game.
  const bhN = regionTrace('boxhead', 'native', { floaterText: '80' });
  const bhA = regionTrace('boxhead', 'native-again', { floaterText: '36' });
  const bhB = regionTrace('boxhead', 'bridge-guard', { floaterText: '10' });
  const bh = compareGameTraces({ gameId: 'boxhead', native: bhN, nativeAgain: bhA, bridge: bhB });
  assert.equal(bh.nativeDeterministic, false, 'region declared for random-dice must not leak to boxhead');
  assert.equal(bh.bridgeMatchesNative, false);
});

test('M310 teeth: report discloses the ignored region + keeps ignoreRects=false and live field names unchanged', () => {
  const report = buildDualRunReport({
    rawTraces: [
      regionTrace('random-dice', 'native', { floaterText: '80' }),
      regionTrace('random-dice', 'native-again', { floaterText: '36' }),
      regionTrace('random-dice', 'bridge-guard', { floaterText: '41' }),
      regionTrace('boxhead', 'native', { hudText: 'HUD' }),
      regionTrace('boxhead', 'native-again', { hudText: 'HUD' }),
      regionTrace('boxhead', 'bridge-guard', { hudText: 'HUD' }),
    ],
    games: ['random-dice', 'boxhead'],
    environment: { fake: true },
  });
  assert.equal(report.ignoreRects, false, 'geometry caliber untouched');
  assert.equal(report.ignoreLiveFields, true, 'live caliber is the declared timer fields only');
  assert.deepEqual(report.liveFieldNames, ['hudState.timeText'], 'live field list unchanged for this game set');
  assert.deepEqual(Object.keys(report.ignoredDomRegions), ['random-dice']);
  assert.equal(report.ignoredDomRegions['random-dice'][0].selector, '#floaters');
  assert.deepEqual(report.ignoredDomRegionNames, ['random-dice #floaters']);
  assert.equal(report.stats.ignoredDomRegionsGames, 1);
  assert.equal(report.stats.allNativeDeterministic, true);
  assert.equal(report.stats.allBridgeMatched, true);
  const md = renderMarkdownReport(report);
  assert.ok(md.includes('ignoreRects=false（严格含几何）'), 'strict geometry caliber still disclosed');
  assert.ok(md.includes('已知随机 DOM 区域局部忽略'), 'md discloses the local ignore');
  assert.ok(md.includes('random-dice #floaters'), 'md names the exact region');
  assert.ok(md.includes('random-demo-floaters'), 'md carries the label');
  assert.ok(md.includes('scope=child-subtree'), 'md carries the scope');
  const rdSection = md.slice(md.indexOf('## random-dice'), md.indexOf('## boxhead'));
  assert.ok(rdSection.includes('已知随机 DOM 区域局部忽略：random-dice #floaters'));
  assert.ok(!rdSection.includes('首个桥臂分歧步骤'), 'disclosed region must not hide a real divergent step');
  // A sweep without random-dice discloses "无" and no region names.
  const clean = buildDualRunReport({
    rawTraces: [
      regionTrace('boxhead', 'native', { hudText: 'HUD' }),
      regionTrace('boxhead', 'native-again', { hudText: 'HUD' }),
      regionTrace('boxhead', 'bridge-guard', { hudText: 'HUD' }),
    ],
    games: ['boxhead'],
    environment: { fake: true },
  });
  assert.deepEqual(clean.ignoredDomRegionNames, []);
  assert.ok(renderMarkdownReport(clean).includes('已知随机 DOM 区域局部忽略：无'));
});

// ---------------------------------------------------------------------------
// 3) trajectory selector fixes (fruit-ninja / crossy-road / sheep-sheep)
// ---------------------------------------------------------------------------

test('M310 teeth: fruit-ninja sound toggle hits the visible start-screen #start-sound (not hidden #sound-btn)', () => {
  const steps = GAME_STEPS['fruit-ninja'];
  assert.equal(assertValidSteps('fruit-ninja', steps), true);
  const byName = new Map(steps.map((s) => [s.name, s]));
  for (const name of ['toggle-sound', 'toggle-sound-back']) {
    const s = byName.get(name);
    assert.ok(s, `${name} step stays declared`);
    assert.equal(s.action, 'click');
    assert.equal(s.selector, '#start-sound', `${name} must target the visible start-screen toggle`);
    assert.notEqual(s.force, true, `${name} is a plain visible click (no force bypass)`);
  }
  assert.equal(steps.some((s) => s.selector === '#sound-btn'), false, 'hidden HUD #sound-btn must not be targeted on the start screen');
  const names = steps.map((s) => s.name);
  assert.ok(names.indexOf('toggle-sound') < names.indexOf('start-game'));
  assert.ok(names.indexOf('toggle-sound-back') < names.indexOf('start-game'));
  assert.ok(steps.some((s) => s.selector === '#start-btn'), 'start-game entry preserved');
  // Negative control: the M301 selector would fail this teeth check.
  const oldSelectors = ['#sound-btn', '#sound-btn'];
  assert.equal(oldSelectors.every((sel) => sel === '#start-sound'), false);
});

test('M310 teeth: crossy-road acknowledges the auto-opened boot tutorial before clicking #help-btn', () => {
  const steps = GAME_STEPS['crossy-road'];
  assert.equal(assertValidSteps('crossy-road', steps), true);
  const names = steps.map((s) => s.name);
  const idx = (n) => names.indexOf(n);
  const byName = new Map(steps.map((s) => [s.name, s]));
  assert.equal(byName.get('tutorial-boot').action, 'waitFor');
  assert.equal(byName.get('tutorial-boot').expect, '#tutorial', 'boot tutorial auto-opens on a fresh profile');
  assert.equal(byName.get('close-boot-tutorial').selector, '#tutorial-close');
  assert.equal(byName.get('open-tutorial').selector, '#help-btn', 'real help button hit after the boot tutorial closes');
  assert.equal(byName.get('close-tutorial').selector, '#tutorial-close');
  assert.ok(idx('tutorial-boot') < idx('close-boot-tutorial'), 'boot tutorial is awaited first');
  assert.ok(idx('close-boot-tutorial') < idx('open-tutorial'), '#help-btn click only after the covering tutorial is closed');
  assert.ok(idx('open-tutorial') < idx('close-tutorial'));
  assert.ok(idx('close-tutorial') < idx('open-records'));
  // The first #tutorial-close click must precede the first #help-btn click.
  const firstHelp = steps.findIndex((s) => s.action === 'click' && s.selector === '#help-btn');
  const firstTutorialClose = steps.findIndex((s) => s.action === 'click' && s.selector === '#tutorial-close');
  assert.ok(firstTutorialClose >= 0 && firstTutorialClose < firstHelp, 'tutorial must be closed before #help-btn is clickable');
  assert.ok(steps.some((s) => s.selector === '#play-btn'));
  assert.ok(steps.some((s) => s.selector === '#records-close'));
  assert.ok(steps.some((s) => s.selector === '#pause-exit'));
});

test('M310 teeth: sheep-sheep view toggle runs in-game and pause/resume use the Escape handler', () => {
  const steps = GAME_STEPS['sheep-sheep'];
  assert.equal(assertValidSteps('sheep-sheep', steps), true);
  const names = steps.map((s) => s.name);
  const idx = (n) => names.indexOf(n);
  const byName = new Map(steps.map((s) => [s.name, s]));
  assert.equal(byName.get('toggle-view').selector, '#view-btn');
  assert.equal(byName.get('toggle-view-back').selector, '#view-btn');
  assert.ok(idx('dismiss-tutorial') < idx('toggle-view'), '#view-btn lives in the in-game HUD — must run after the level/tutorial opens');
  assert.ok(idx('toggle-view-back') < idx('pause-game'));
  assert.equal(byName.get('pause-game').action, 'pressKey');
  assert.equal(byName.get('pause-game').key, 'Escape', 'Escape is the game handler (playing->paused); #pause-btn is covered by #progress-wrap');
  assert.equal(byName.get('pause-again').action, 'pressKey');
  assert.equal(byName.get('pause-again').key, 'Escape');
  assert.equal(steps.some((s) => s.action === 'click' && s.selector === '#pause-btn'), false, 'covered #pause-btn must not be clicked bare');
  assert.equal(byName.get('resume-game').selector, '#resume-btn');
  assert.equal(byName.get('quit-to-menu').selector, '#pause-menu-btn');
  assert.ok(idx('pause-game') < idx('resume-game'));
  assert.ok(idx('resume-game') < idx('pause-again'));
  assert.ok(idx('pause-again') < idx('quit-to-menu'));
  assert.ok(steps.some((s) => s.selector === '#start-btn'));
  assert.ok(steps.some((s) => s.selector === '#help-close'));
});

test('M310 teeth: boxhead awaits the adaptive-quality canvas lock before the first snapshot', () => {
  const steps = GAME_STEPS.boxhead;
  assert.equal(assertValidSteps('boxhead', steps), true);
  assert.equal(steps[0].name, 'stage-lock', 'the canvas lock wait must be the first step');
  assert.equal(steps[0].action, 'waitFor');
  assert.equal(steps[0].expect, '#stage[width="390"]', 'locked tier-0 backing store at DPR1 = 390px wide');
  const byName = new Map(steps.map((s) => [s.name, s]));
  assert.ok(byName.has('title-stable') && byName.get('title-stable').action === 'waitMs');
  const lockIdx = steps.findIndex((s) => s.name === 'stage-lock');
  const helpIdx = steps.findIndex((s) => s.selector === '#main-menu [data-act="help"]');
  assert.ok(lockIdx < helpIdx, 'lock wait precedes the first interactive step and every snapshot');
  // Negative control: the pre-M310 trajectory began at title-stable (the
  // transient 234x506 canvas could land on only one arm at step #2).
  assert.notEqual(steps[0].name, 'title-stable');
});

test('M310 teeth: boxhead start-game click waits for the settled in-game state (async Game.create race)', () => {
  const steps = GAME_STEPS.boxhead;
  const names = steps.map((s) => s.name);
  const idx = (n) => names.indexOf(n);
  const start = steps.find((s) => s.name === 'start-game');
  assert.equal(start.action, 'click');
  assert.equal(start.selector, '#start-btn');
  assert.equal(start.waitFor, 'html.in-game:not(.loading)', 'post-click condition: loading removed + in-game present');
  assert.ok(idx('start-game') < idx('in-game-ready'), 'in-game-ready waitFor #hud follows the settled start');
  // Schema validation has teeth for the optional post-click condition.
  assert.equal(assertValidSteps('boxhead', steps), true);
  assert.throws(() => assertValidSteps('boxhead', [
    { name: 'a', action: 'waitMs', ms: 1, waitFor: 'html.in-game' }, { name: 'b', action: 'click', selector: '#x' },
    { name: 'c', action: 'click', selector: '#y' }, { name: 'd', action: 'click', selector: '#z' }, { name: 'e', action: 'click', selector: '#w' },
  ]), /waitFor is only supported on click steps/);
  assert.throws(() => assertValidSteps('boxhead', [
    { name: 'a', action: 'click', selector: '#x', waitFor: '' }, { name: 'b', action: 'click', selector: '#y' },
    { name: 'c', action: 'click', selector: '#z' }, { name: 'd', action: 'click', selector: '#w' }, { name: 'e', action: 'click', selector: '#v' },
  ]), /waitFor must be a non-empty selector string/);
  // Worker wires the post-click wait after the click and before the snapshot.
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'remote-worker.mjs'), 'utf8');
  const clickAt = src.indexOf("await page.locator(s.selector).first().click(");
  const waitAt = src.indexOf('page.waitForSelector(s.waitFor, { state: \'attached\'', clickAt);
  const settleAt = src.indexOf('page.evaluate(settleWaitInPage', clickAt);
  assert.ok(clickAt > 0 && waitAt > clickAt && settleAt > waitAt, 'order: click -> post-click waitFor -> settle -> snapshot');
});

// ---------------------------------------------------------------------------
// 3b) shipped HTML / source alignment (optional: needs external games root)
// ---------------------------------------------------------------------------

test('M310 teeth: selectors exist in the shipped game HTML/source (skips without games root)', (t) => {
  let root;
  try {
    root = resolveGamesRoot(undefined);
  } catch {
    t.skip('external games sibling/outer repo not present in this checkout');
    return;
  }
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  // fruit-ninja: #start-sound is inside the visible start screen; the
  // hidden #hud owns #sound-btn; both are wired to toggleMute.
  const fruitHtml = read('fruit-ninja/site/index.html');
  const fruitMain = read('fruit-ninja/src/main.ts');
  assert.ok(fruitHtml.includes('id="start-sound"'));
  assert.ok(fruitHtml.indexOf('id="start-sound"') > fruitHtml.indexOf('id="screen-start"'), '#start-sound belongs to the start screen');
  assert.ok(fruitHtml.indexOf('id="sound-btn"') < fruitHtml.indexOf('id="screen-start"'), '#sound-btn lives in the HUD before the start screen markup');
  assert.ok(fruitHtml.includes('<header class="hud" id="hud" hidden>'), '#hud is hidden on the start screen');
  assert.ok(fruitMain.includes("startSound.addEventListener('click', toggleMute)"));
  // crossy-road: boot auto-opens the tutorial and #tutorial-close exists.
  const crossyHtml = read('crossy-road/site/game.html');
  const crossyMain = read('crossy-road/src/main.ts');
  for (const id of ['help-btn', 'tutorial', 'tutorial-close', 'records-close', 'pause-exit']) {
    assert.ok(crossyHtml.includes(`id="${id}"`), `crossy-road game.html must keep #${id}`);
  }
  assert.ok(crossyMain.includes('!tutorialSeen()'), 'boot auto-opens the tutorial on a fresh profile');
  assert.ok(crossyMain.includes("tutorialCloseBtn.addEventListener('click', closeTutorial)"));
  assert.ok(crossyMain.includes("helpBtn.addEventListener('click'"));
  // sheep-sheep: #view-btn is inside #hud; Escape handler pauses/resumes.
  const sheepHtml = read('sheep-sheep/site/game.html');
  const sheepMain = read('sheep-sheep/src/main.ts');
  const hudAt = sheepHtml.indexOf('id="hud"');
  const viewAt = sheepHtml.indexOf('id="view-btn"');
  const menuAt = sheepHtml.indexOf('id="menu"');
  assert.ok(hudAt > 0 && viewAt > hudAt && viewAt < menuAt, '#view-btn sits in the HUD, not the menu screen');
  for (const id of ['pause-menu-btn', 'resume-btn', 'tutorial-start', 'help-close']) {
    assert.ok(sheepHtml.includes(`id="${id}"`), `sheep-sheep game.html must keep #${id}`);
  }
  assert.ok(sheepMain.includes("event.key === 'Escape'"));
  assert.ok(sheepMain.includes("mode = 'paused'; showScreen('pause')"), 'Escape pauses during play');
  // random-dice: the menu demo battle is seeded randomly and owns #floaters.
  const rdApp = read('random-dice/src/app.ts');
  assert.ok(rdApp.includes('private startDemo(): void'));
  assert.ok(rdApp.includes('Math.random()'));
  assert.ok(rdApp.includes("floaters.id = 'floaters'"));
  assert.ok(rdApp.includes('this.startDemo();'), 'enterMenu always starts the random demo');
  // boxhead: adaptive-quality lock sets the #stage canvas backing size.
  const boxDemo = read('boxhead/src/demo/gameDemo.ts');
  assert.ok(boxDemo.includes("renderer.domElement.id = 'stage'"));
  assert.ok(boxDemo.includes('capLocked = true'), 'quality lock path exists');
  assert.ok(boxDemo.includes('renderer.setPixelRatio(ratio)'));
  assert.ok(boxDemo.includes('renderer.setSize(v.w, v.h)'), 'layout writes canvas backing width/height');
  assert.ok(boxDemo.includes("root.classList.add('loading')"), 'start() enters the loading state');
  assert.ok(boxDemo.includes("root.classList.add('in-game')"), 'start() marks in-game only after await Game.create');
  assert.ok(boxDemo.includes("root.classList.remove('loading')"), 'loading is cleared in finally');
});
