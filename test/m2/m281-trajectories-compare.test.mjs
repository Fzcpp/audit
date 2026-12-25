import test from 'node:test';
import assert from 'node:assert/strict';

import {
  M2_GAMES,
  GAME_STEPS,
  GAME_PROBES,
  GAME_ENTRY,
  LIVE_PROBE_FIELDS,
  GAME_LIVE_FIELDS,
  getGameSteps,
  getGameProbes,
  getGameLiveFields,
  unionLiveProbeFields,
  assertValidSteps,
} from '../../tools/m2/trajectories.mjs';
import {
  compareTraces,
  compareStepSnapshots,
  normalizeSnapshot,
} from '../../tools/m2/trace-normalize.mjs';
import {
  buildDualRunReport,
  compareGameTraces,
  summarizePageErrors,
  liveFieldNames,
  renderMarkdownReport,
} from '../../tools/m2/compare.mjs';

// ---------------------------------------------------------------------------
// M281 teeth: trajectories for all 9 games, live-field caliber,
// pageerror sweep summary. No browser, no fixtures on disk.
// ---------------------------------------------------------------------------

test('M281 teeth: all 9 games declare valid trajectories, entries and probes', () => {
  assert.deepEqual(M2_GAMES, [
    'clash-royale', 'boxhead', 'metro-dash', 'fruit-ninja', 'brick-breaker',
    'crossy-road', 'flippy-knife', 'sheep-sheep', 'random-dice',
  ]);
  for (const id of M2_GAMES) {
    assert.equal(assertValidSteps(id, getGameSteps(id)), true, `${id} trajectory must validate`);
    assert.ok(GAME_ENTRY[id], `${id} must declare an entry html`);
    assert.ok(getGameProbes(id).length >= 1, `${id} must declare probes`);
    assert.ok(GAME_STEPS[id].length >= 5, `${id} must have a minimal trajectory`);
  }
});

test('M281 teeth: clash pause uses Escape + force clicks, never a bare #pause-btn click', () => {
  const steps = GAME_STEPS['clash-royale'];
  const byName = new Map(steps.map((s) => [s.name, s]));
  assert.equal(byName.get('pause-battle').action, 'pressKey');
  assert.equal(byName.get('pause-battle').key, 'Escape');
  assert.equal(byName.get('pause-again').action, 'pressKey');
  assert.equal(byName.get('resume-battle').action, 'pressKey', 'resume via Escape: the modal button is not visible to Playwright force clicks either (run1)');
  assert.equal(byName.get('quit-to-title').force, true);
  assert.equal(
    steps.some((s) => s.action === 'click' && s.selector === '#pause-btn'),
    false,
    'the covered pause button must not be clicked bare (run5 timeout)',
  );
});

test('M281 teeth: minimal trajectories avoid exit/lethal controls', () => {
  // Hub-exit (posts lowpoly:exit / navigates away) and destructive
  // controls must never be trajectory targets; in-page pause-menu
  // buttons (#pause-menu-btn, #pause-exit in brick-breaker is a
  // return-to-title) are fine and intentionally not matched here.
  const forbidden = /over-exit|menu-exit|#exit-btn|pause-exit-btn|reload|reset|surrender/;
  for (const id of M2_GAMES) {
    for (const s of GAME_STEPS[id]) {
      if (s.selector) {
        assert.equal(forbidden.test(s.selector), false, `${id}/${s.name} must not target an exit/reset control: ${s.selector}`);
      }
    }
  }
  // Deterministic entries must exist for the swept games. (M301 A2:
  // metro-dash deliberately has NO #start-btn step — post-start HUD
  // texts are wall-clock integrals; its teeth live in
  // m301-settle-trajectory.test.mjs.)
  assert.equal(GAME_STEPS['metro-dash'].some((s) => s.selector === '#start-btn'), false, 'metro A2: no run start (wall-clock HUD texts)');
  assert.ok(GAME_STEPS['fruit-ninja'].some((s) => s.selector === '#start-btn'));
  assert.ok(GAME_STEPS['brick-breaker'].some((s) => s.selector === '#btn-endless'));
  assert.ok(GAME_STEPS['flippy-knife'].some((s) => s.selector === '#start-btn'));
  assert.ok(GAME_STEPS['sheep-sheep'].some((s) => s.selector === '#start-btn'));
  assert.ok(GAME_STEPS['crossy-road'].some((s) => s.selector === '#play-btn'));
});

function hudTrace(arm, timeText, zombiesText, scoreText = '0') {
  return {
    gameId: 'boxhead',
    arm,
    steps: [{
      index: 13, name: 'aim-move', action: 'mouseMove', ok: true,
      snapshot: {
        root: { node: 'element', tag: 'div', id: '', attrs: {}, children: [] },
        screens: {},
        probes: {
          hudState: {
            inGame: true, hudVisible: true,
            scoreText, timeText, waveText: '1', zombiesText,
            weaponText: '手枪', ammoText: '∞', hpText: '100',
            slots: 0, pauseHidden: true,
          },
        },
      },
    }],
    pageErrors: [],
    bridgeStats: arm === 'bridge-guard' ? { setAttribute: { calls: 1 } } : null,
  };
}

test('M281 teeth: boxhead wall-clock fields are live (native passes match), deterministic fields still compared', () => {
  const a = hudTrace('native', '0:07', '3');
  const b = hudTrace('native-again', '0:08', '3');
  // The dual-run report's caliber declares live fields: the
  // 1s-boundary tick must not break determinism under it.
  assert.equal(compareTraces(a, b, { liveProbeFields: LIVE_PROBE_FIELDS }).matched, true);
  // With the live caliber disabled the tick is a real mismatch again
  // (proves the exclusion is exactly the declared fields).
  assert.equal(compareTraces(a, b, { liveProbeFields: {} }).matched, false);
  // zombiesText is NOT live (P2-2): a real #h-zombies regression must
  // mismatch even under the caliber.
  const z = hudTrace('native-again', '0:08', '4');
  assert.equal(compareTraces(a, z, { liveProbeFields: LIVE_PROBE_FIELDS }).matched, false);
  // A deterministic HUD difference (score) still mismatches.
  const c = hudTrace('native-again', '0:08', '3', '500');
  assert.equal(compareTraces(a, c, { liveProbeFields: LIVE_PROBE_FIELDS }).matched, false);
  const cmp = compareStepSnapshots(
    hudTrace('native', '0:07', '3').steps[0].snapshot,
    hudTrace('bridge-guard', '0:09', '3').steps[0].snapshot,
    { liveProbeFields: LIVE_PROBE_FIELDS },
  );
  assert.equal(cmp.matched, true);
});

test('M281 teeth: live values stay in the trace under snapshot.live', () => {
  const snap = normalizeSnapshot(hudTrace('native', '0:07', '3').steps[0].snapshot, { liveProbeFields: LIVE_PROBE_FIELDS });
  assert.equal(snap.live.hudState.timeText, '0:07');
  assert.equal('timeText' in snap.probes.hudState, false);
  assert.equal(snap.probes.hudState.zombiesText, '3', 'zombiesText stays compared in probes');
  assert.equal(snap.probes.hudState.scoreText, '0');
  assert.ok(liveFieldNames().includes('hudState.timeText'));
  assert.ok(liveFieldNames().includes('battleState.timerText'));
  // liveFieldNames respects its argument (P2-4): no caliber, no names.
  assert.deepEqual(liveFieldNames({}), []);
  assert.deepEqual(liveFieldNames(getGameLiveFields('boxhead')), ['hudState.timeText']);
  assert.deepEqual(getGameLiveFields('metro-dash'), {});
  assert.deepEqual(unionLiveProbeFields(['boxhead', 'clash-royale']), {
    hudState: ['timeText'],
    battleState: ['timerText'],
  });
  assert.equal('genericState' in LIVE_PROBE_FIELDS, false, 'genericState never emits timer fields; no dead declaration');
  assert.deepEqual(GAME_LIVE_FIELDS['random-dice'], {});
});

test('M281 teeth: pageerror sweep summary rolls up honestly', () => {
  const mk = (gameId, arm, pageErrors) => ({
    gameId, arm,
    steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: { root: { node: 'element', tag: 'div', id: '', attrs: {}, children: [] }, screens: {} } }],
    pageErrors,
    bridgeStats: arm === 'bridge-guard' ? { setAttribute: { calls: 1 } } : null,
  });
  const clean = buildDualRunReport({
    rawTraces: [
      mk('boxhead', 'native', []), mk('boxhead', 'native-again', []), mk('boxhead', 'bridge-guard', []),
      mk('clash-royale', 'native', []), mk('clash-royale', 'native-again', []), mk('clash-royale', 'bridge-guard', []),
    ],
    games: ['boxhead', 'clash-royale'],
    environment: { fake: true },
  });
  assert.equal(clean.pageErrorSummary.allZero, true);
  assert.equal(clean.pageErrorSummary.totalPageErrors, 0);
  assert.equal(clean.stats.allPageErrorsZero, true);
  assert.equal(clean.ignoreLiveFields, true);

  const dirty = buildDualRunReport({
    rawTraces: [
      mk('boxhead', 'native', [{ message: 'boom' }]), mk('boxhead', 'native-again', []), mk('boxhead', 'bridge-guard', []),
      mk('clash-royale', 'native', []), mk('clash-royale', 'native-again', []), mk('clash-royale', 'bridge-guard', [{ message: 'x' }, { message: 'y' }]),
    ],
    games: ['boxhead', 'clash-royale'],
    environment: { fake: true },
  });
  const summary = summarizePageErrors(dirty.gameResults);
  assert.equal(summary.allZero, false);
  assert.equal(summary.totalPageErrors, 3);
  assert.deepEqual(summary.gamesWithPageErrors.sort(), ['boxhead', 'clash-royale']);
  assert.equal(dirty.stats.totalPageErrors, 3);
  assert.equal(dirty.stats.bridgePageErrorsTotal, 2);
});

test('M281 R2 teeth: crashed-arm placeholder never sweeps green (P2-1)', () => {
  // Model the remote-worker's fault-isolation placeholder exactly:
  // present trace, steps: [], pageErrors: [], flowError set. The
  // sweep must read it as missing/unknown, not a measured zero.
  const crashedBridge = {
    gameId: 'boxhead', arm: 'bridge-guard',
    steps: [], pageErrors: [], consoleErrors: [],
    flowError: 'context crashed mid-arm',
    bridgeStats: null, installStatus: 'missing-stats', installError: null, bridgeArmOk: false,
    completedArm: false, expectedSteps: 20,
  };
  const report = buildDualRunReport({
    rawTraces: [
      hudTrace('native', '0:01', '1'),
      hudTrace('native-again', '0:01', '1'),
      crashedBridge,
      hudTraceFor('clash-royale', 'native'),
      hudTraceFor('clash-royale', 'native-again'),
      hudTraceFor('clash-royale', 'bridge-guard'),
    ],
    games: ['boxhead', 'clash-royale'],
    environment: { fake: true },
  });
  assert.equal(report.stats.allPageErrorsZero, false, 'crashed arm must not report all-zero sweep');
  assert.equal(report.pageErrorSummary.allZero, false);
  const box = report.pageErrorSummary.perGame.find((g) => g.gameId === 'boxhead');
  assert.equal(box.missing, true);
  assert.ok(box.missingArms.includes('bridge-guard'), `missingArms=${JSON.stringify(box.missingArms)}`);
  assert.equal(box.total, 0, 'placeholder contributes no counted errors, only missing state');
  const clash = report.pageErrorSummary.perGame.find((g) => g.gameId === 'clash-royale');
  assert.equal(clash.missing, false);
  // Native crash placeholder likewise blocks the sweep.
  const natCrash = buildDualRunReport({
    rawTraces: [
      { gameId: 'boxhead', arm: 'native', steps: [], pageErrors: [], flowError: 'goto timeout', completedArm: false },
      hudTrace('native-again', '0:01', '1'),
      hudTrace('bridge-guard', '0:01', '1'),
    ],
    games: ['boxhead'],
    environment: { fake: true },
  });
  assert.equal(natCrash.pageErrorSummary.allZero, false);
  assert.ok(natCrash.pageErrorSummary.perGame[0].missingArms.includes('native'));
  // A completed arm with zero steps is likewise unknown (defensive:
  // steps.length === 0 without flowError still blocks green).
  const emptySteps = buildDualRunReport({
    rawTraces: [
      { gameId: 'boxhead', arm: 'native', steps: [], pageErrors: [], flowError: null },
      hudTrace('native-again', '0:01', '1'),
      hudTrace('bridge-guard', '0:01', '1'),
    ],
    games: ['boxhead'],
    environment: { fake: true },
  });
  assert.equal(emptySteps.pageErrorSummary.allZero, false);
});

function hudTraceFor(gameId, arm) {
  const t = hudTrace(arm, '0:01', '1');
  t.gameId = gameId;
  return t;
}

test('M281-R3 teeth: random-dice return-to-title targets the panel 返回 button, not a diff-card 出战 (P2-1)', () => {
  // Verified against games/random-dice/src/ui/screens.ts buildDifficulty
  // (L195-221) and site/dist/game.js (isomorphic): the difficulty
  // panel's direct-child buttons are only the 返回 ghost button;
  // 出战 lives inside .diff-card, 编辑卡组 inside .diff-current.
  // The R2 `.screen:not(.hidden) button:last-of-type` matched the
  // easy card's 出战 first (Playwright .first()) and entered a
  // randomly-seeded live battle. Pin the exact replacement chain and
  // forbid the broad-match shape from coming back.
  const steps = GAME_STEPS['random-dice'];
  const byName = new Map(steps.map((s) => [s.name, s]));
  const ret = byName.get('return-to-title');
  assert.equal(ret.action, 'click');
  assert.equal(ret.selector, '.screen.difficulty .panel > button.ghost:last-child');
  assert.equal(byName.get('menu-again').action, 'waitFor', 'must assert the menu is actually shown again');
  assert.equal(byName.get('menu-again').expect, '.screen.menu');
  for (const s of steps) {
    if (s.selector) assert.ok(!s.selector.includes(':last-of-type'), `${s.name} must not use :last-of-type wide match: ${s.selector}`);
  }
});

test('M281-R3 teeth: unionLiveProbeFields throws on unknown gameId like its sibling getters', () => {
  assert.throws(() => unionLiveProbeFields(['no-such-game']), /Unsupported M2 game/);
  assert.throws(() => getGameLiveFields('no-such-game'), /Unsupported M2 game/);
  assert.deepEqual(unionLiveProbeFields([]), {});
});

test('M281-R3 teeth: crashed placeholder renders missing/flowError, never 全臂 ok=true (non-blocking)', () => {
  const crashedBridge = {
    gameId: 'boxhead', arm: 'bridge-guard',
    steps: [], pageErrors: [], consoleErrors: [],
    flowError: 'context crashed mid-arm',
    bridgeStats: null, installStatus: 'missing-stats', installError: null, bridgeArmOk: false,
    completedArm: false, expectedSteps: 20,
  };
  const report = buildDualRunReport({
    rawTraces: [
      hudTrace('native', '0:01', '1'),
      hudTrace('native-again', '0:01', '1'),
      crashedBridge,
    ],
    games: ['boxhead'],
    environment: { fake: true },
  });
  const md = renderMarkdownReport(report);
  const section = md.slice(md.indexOf('## boxhead'));
  assert.ok(section.includes('崩溃占位'), `section must disclose the placeholder:\n${section.slice(0, 600)}`);
  assert.ok(section.includes('missingArms: bridge-guard'), 'section must name the missing arm');
  assert.ok(!section.includes('失败步骤：无（全臂 ok=true）'), 'placeholder must not render as all-ok');
  assert.ok(!section.includes('全部步骤快照与 native 一致'), 'placeholder must not claim snapshot agreement');
});

test('M281 teeth: missing traces never sweep clean', () => {
  const report = buildDualRunReport({
    rawTraces: [],
    games: ['boxhead', 'metro-dash'],
    environment: { fake: true },
  });
  assert.equal(report.pageErrorSummary.allZero, false);
  assert.equal(report.pageErrorSummary.perGame.every((g) => g.missing), true);
  const r = compareGameTraces({ gameId: 'boxhead', native: null, nativeAgain: null, bridge: null });
  assert.equal(r.bridgeMatchesNative, false);
  assert.equal(r.nativeDeterministic, false);
});
