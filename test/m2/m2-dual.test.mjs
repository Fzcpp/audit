import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  normalizeTrace,
  normalizeNode,
  normalizeSnapshot,
  compareTraces,
  compareStepSnapshots,
  canonicalOuterHtmlOf,
  structuralChildren,
} from '../../tools/m2/trace-normalize.mjs';
import { getGameSteps, getGameProbes, assertValidSteps, M2_GAMES } from '../../tools/m2/trajectories.mjs';
import { buildDualRunReport, renderMarkdownReport, compareGameTraces } from '../../tools/m2/compare.mjs';
import { parseArgs, buildRemotePayload, resolveGamesRoot, mergeArmFiles } from '../../tools/m2/run-m2-dual.mjs';
import { buildM2InitScript, buildM2RunnerSource, assertBundleSelfContained } from '../../tools/m2/bundle.mjs';
import { snapshotInPage } from '../../tools/m2/snapshot.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');

function branch(url) {
  return { gameId: 'fake', arm: 'native', steps: [{ index: 0, name: 's', action: 'waitMs', ok: true, snapshot: { root: { node: 'element', tag: 'div', id: 'a', attrs: { class: 'x' }, children: [{ node: 'text', text: url }] }, screens: {} } }], pageErrors: [] };
}

test('normalizer strips volatile fields and run ids but keeps semantic diffs', () => {
  const a = branch('hello');
  a.steps[0].snapshot.t = 123;
  const b = branch('hello');
  b.steps[0].snapshot.t = 999;
  assert.equal(compareTraces(a, b).matched, true);

  const c = branch('world');
  assert.equal(compareTraces(a, c).matched, false);
  assert.ok(compareTraces(a, c).diffs.length > 0);

  const d = branch('hello');
  d.steps[0].snapshot.root.attrs.class = 'y';
  assert.equal(compareTraces(a, d).matched, false, 'class change must mismatch');

  const e = branch('hello');
  e.steps[0].snapshot.root.children[0].text = 'run-1-abc-0 changed';
  const f = branch('run-2-def-0 changed');
  assert.equal(compareTraces(e, f).matched, true, 'run-unique ids normalize away');
});

test('compareTraces honesty: missing traces never match', () => {
  assert.equal(compareTraces(null, null).matched, false);
  assert.equal(compareTraces({}, {}).matched, false);
  assert.equal(compareTraces(branch('x'), null).matched, false);
  assert.equal(compareTraces(branch('x'), branch('x')).matched, true);
});

test('structuralChildren drops whitespace-only formatting text but keeps sole text child', () => {
  const kids = [
    { node: 'text', text: '  \n ' },
    { node: 'element', tag: 'span', id: '', attrs: {}, children: [] },
    { node: 'text', text: 'hi' },
  ];
  assert.equal(structuralChildren(kids).length, 2);
  assert.equal(structuralChildren([{ node: 'text', text: '   ' }]).length, 1);
});

test('normalizeNode sorts attrs, drops data-uid, keeps dataset and checked', () => {
  const n = normalizeNode({
    node: 'element', tag: 'INPUT', id: 'cb', attrs: { 'data-uid': 'x', type: 'checkbox', class: 'a' },
    dataset: { dragged: '1' }, checked: true, disabled: false, children: [],
  });
  assert.equal(n.tag, 'input');
  assert.deepEqual(Object.keys(n.attrs), ['class', 'type']);
  assert.deepEqual(n.dataset, { dragged: '1' });
  assert.equal(n.checked, true);
});

test('canonicalOuterHtmlOf is stable across attribute order', () => {
  const x = { node: 'element', tag: 'div', id: '', attrs: { title: 't', class: 'a b' }, children: [{ node: 'text', text: 'hi' }] };
  const y = { node: 'element', tag: 'div', id: '', attrs: { class: 'a b', title: 't' }, children: [{ node: 'text', text: 'hi' }] };
  assert.equal(canonicalOuterHtmlOf(normalizeNode(x)), canonicalOuterHtmlOf(normalizeNode(y)));
});

test('compareStepSnapshots ignoreRects drops geometry only', () => {
  const s1 = { root: normalizeNode({ node: 'element', tag: 'div', id: '', attrs: {}, rect: { x: 1, y: 2, width: 3, height: 4 }, children: [] }) };
  const s2 = { root: normalizeNode({ node: 'element', tag: 'div', id: '', attrs: {}, rect: { x: 9, y: 9, width: 9, height: 9 }, children: [] }) };
  assert.equal(compareStepSnapshots(s1, s2).matched, false);
  assert.equal(compareStepSnapshots(s1, s2, { ignoreRects: true }).matched, true);
});

test('trajectories valid for both games with probes', () => {
  for (const id of M2_GAMES) {
    assert.equal(assertValidSteps(id, getGameSteps(id)), true);
    assert.ok(getGameSteps(id).length >= 5, `${id} must keep the >=5 step guard`);
    assert.ok(getGameProbes(id).length >= 2);
  }
  assert.throws(() => assertValidSteps('clash-royale', [{ name: 'x', action: 'click' }]));
});

test('compareGameTraces distinguishes determinism from bridge agreement', () => {
  // Bridge traces carry real installer stats: agreement requires the
  // installer to have run (M265 P1-1 gate), so fixtures model that.
  const STUB_STATS = { setAttribute: { calls: 1, changed: 1, sameValue: 0 } };
  const mk = (arm, cls) => ({
    gameId: 'clash-royale', arm, steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: { root: { node: 'element', tag: 'div', id: '', attrs: { class: cls }, children: [{ node: 'text', text: 'hi' }] }, screens: {} } }], pageErrors: [],
    bridgeStats: arm === 'bridge-guard' ? STUB_STATS : null,
  });
  const native = mk('native', 'a');
  const nativeAgain = mk('native-again', 'a');
  const bridgeBad = mk('bridge-guard', 'b');
  const r1 = compareGameTraces({ gameId: 'clash-royale', native, nativeAgain, bridge: bridgeBad });
  assert.equal(r1.nativeDeterministic, true);
  assert.equal(r1.bridgeMatchesNative, false);
  assert.equal(r1.firstDivergentStep.stepIndex, 0);
  const bridgeOk = mk('bridge-guard', 'a');
  const r2 = compareGameTraces({ gameId: 'clash-royale', native, nativeAgain, bridge: bridgeOk });
  assert.equal(r2.bridgeMatchesNative, true);
  assert.equal(r2.firstDivergentStep, null);
});

test('buildDualRunReport + markdown render honest stats', () => {
  const mk = (gameId, arm, cls) => ({
    gameId, arm, steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: { root: { node: 'element', tag: 'div', id: '', attrs: { class: cls }, children: [{ node: 'text', text: 'x' }] }, screens: {} } }], pageErrors: arm === 'bridge-guard' && gameId === 'clash-royale' ? [{ message: 'boom' }] : [],
    bridgeStats: arm === 'bridge-guard' ? { setAttribute: { calls: 1, changed: 1, sameValue: 0 } } : null,
  });
  const raw = [
    mk('clash-royale', 'native', 'a'), mk('clash-royale', 'native-again', 'a'), mk('clash-royale', 'bridge-guard', 'a'),
    mk('boxhead', 'native', 'a'), mk('boxhead', 'native-again', 'a'), mk('boxhead', 'bridge-guard', 'b'),
  ];
  const report = buildDualRunReport({ rawTraces: raw, games: ['clash-royale', 'boxhead'], environment: { fake: true } });
  assert.equal(report.stats.games, 2);
  assert.equal(report.stats.bridgeMatchedGames, 1);
  assert.equal(report.stats.allBridgeMatched, false);
  assert.equal(report.stats.bridgePageErrorsTotal, 1);
  const md = renderMarkdownReport(report);
  assert.ok(md.includes('M2 真游戏 Chrome 双跑'));
  assert.ok(md.includes('clash-royale'));
  assert.ok(md.includes('boxhead'));
  assert.ok(md.includes('非正式计时窗'));
});

test('parseArgs defaults and validation', () => {
  const d = parseArgs([]);
  assert.deepEqual(d.games, ['clash-royale', 'boxhead', 'metro-dash', 'fruit-ninja', 'brick-breaker', 'crossy-road', 'flippy-knife', 'sheep-sheep', 'random-dice']);
  assert.ok(d.outDir.endsWith('m265-m2-dom-p0'));
  const c = parseArgs(['--games=boxhead', '--ignore-rects']);
  assert.deepEqual(c.games, ['boxhead']);
  assert.equal(c.ignoreRects, true);
  assert.throws(() => parseArgs(['--games', 'unknown-game']));
  assert.throws(() => parseArgs(['--nope']));
});

test('buildRemotePayload is JSON data only (no functions)', () => {
  const p = buildRemotePayload({
    games: ['clash-royale'],
    sitesRemote: { 'clash-royale': '/tmp/x/sites/clash-royale' },
    bundleScript: 'BUNDLE',
    snapshotScriptFnSource: 'function snapshotInPage(){}',
    stepTimeoutMs: 1234,
  });
  const round = JSON.parse(JSON.stringify(p));
  assert.equal(round.games[0].id, 'clash-royale');
  assert.equal(round.games[0].steps.length, getGameSteps('clash-royale').length);
  assert.ok(round.games[0].steps.every((s) => typeof s === 'object'));
});

test('bundle builds, is self-contained, and loads installer in VM', () => {
  const src = buildM2RunnerSource(AUDIT_ROOT);
  assert.ok(src.length > 50000, `bundle too small: ${src.length}`);
  assertBundleSelfContained(buildM2InitScript(AUDIT_ROOT));
  const ctx = vm.createContext({ console, Promise, setTimeout, clearTimeout });
  vm.runInContext(src, ctx);
  assert.equal(typeof ctx.__M2Modules.__load('tools/m2/bridge-install.mjs').installBridgeGuard, 'function');
  const init = buildM2InitScript(AUDIT_ROOT);
  assert.ok(init.includes('__m2InstallBridge'));
});

test('snapshotInPage is a plain function with bounded output keys', () => {
  assert.equal(typeof snapshotInPage, 'function');
  assert.ok(String(snapshotInPage).includes('snapshotInPage'));
});

test('orchestrator source enforces remote-only + lock + cleanup + no reports writes', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'run-m2-dual.mjs'), 'utf8');
  assert.ok(src.includes('audit-with-browser-lock'));
  assert.ok(src.includes('AUDIT_BROWSER_LOCK_TIMEOUT_SEC=1800'));
  assert.ok(src.includes('mktemp -d /tmp/m2-dual-'));
  assert.ok(src.includes("rm -rf"));
  // Every module the remote worker imports must be staged to the
  // remote temp dir (bridge-verdict.mjs was missed in run2 -> ESM
  // not-found inside the lock window).
  assert.ok(src.includes("'bridge-verdict.mjs'"), 'orchestrator must stage bridge-verdict.mjs alongside remote-worker.mjs');
  // M361: remote-worker still imports ./bridge-verdict.mjs flat; its
  // pageerror-collect dependency tree is staged separately by
  // M2_PAGEERROR_COLLECTOR_STAGING_FILES (see m361-*.test.mjs).
  assert.ok(!src.includes("reports', 'dom-p0'"), 'must not write shared reports');
  assert.ok(src.includes('m265-m2-dom-p0'));
  // token env var names must never be referenced
  assert.ok(!new RegExp('GITHUB' + '_TOKEN|GH' + '_TOKEN').test(src));
});

test('M281-R3 teeth: mergeArmFiles merges per-arm files in sweep order, skips unreadable (P2-2)', () => {
  const t = (gameId, arm, completedArm = true) => ({ gameId, arm, steps: [{ index: 0, name: 's0', ok: true }], completedArm });
  const entries = [
    { filename: 'boxhead__bridge-guard.json', trace: t('boxhead', 'bridge-guard') },
    { filename: 'clash-royale__native.json', trace: t('clash-royale', 'native') },
    { filename: 'boxhead__native-again.json', trace: t('boxhead', 'native-again') },
    { filename: 'boxhead__native.json.tmp', trace: null },
    { filename: 'clash-royale__bridge-guard.json', trace: t('clash-royale', 'bridge-guard', false) },
    { filename: 'garbage.json', trace: { nope: true } },
    { filename: 'other__native.json', trace: t('not-a-game', 'native') },
  ];
  const merged = mergeArmFiles(entries, { games: ['clash-royale', 'boxhead'] });
  assert.deepEqual(merged.traces.map((x) => `${x.gameId}::${x.arm}`), [
    'clash-royale::native',
    'clash-royale::bridge-guard',
    'boxhead::native-again',
    'boxhead::bridge-guard',
  ]);
  // partial derivation the report relies on: completed < total (3 x 2).
  const completed = merged.traces.filter((x) => x.completedArm === true).length;
  assert.ok(completed < 2 * 3, 'hard-kill partial must stay partial');
  assert.deepEqual(mergeArmFiles([], { games: ['boxhead'] }), { traces: [] });
  assert.deepEqual(mergeArmFiles(null), { traces: [] });
});

test('M281-R3 teeth: orchestrator falls back to .arms fetch when raw.json is missing (P2-2)', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'run-m2-dual.mjs'), 'utf8');
  // A hard kill leaves per-arm files but no raw.json; both fetch
  // failures must surface as one honest error, never a silent loss.
  assert.ok(src.includes("${remoteTmpDir}/raw.json.arms"), 'must fetch the per-arm dir on raw.json miss');
  assert.ok(src.includes('mergeArmFiles(armEntries'), 'must merge fetched arm files into { traces }');
  assert.ok(src.includes('no raw.json and no per-arm files fetched'), 'double fetch failure must throw one clear error');
  // The R2 stale comment ("worker already wrote a partial raw.json
  // (incremental writes)") must stay gone — raw.json is end-only now.
  assert.ok(!src.includes('already wrote\na partial raw.json'), 'stale partial-raw.json claim must not return');
});

test('resolveGamesRoot resolves an explicit games root with markers (self-contained)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm2-games-root-'));
  try {
    for (const id of M2_GAMES) {
      fs.mkdirSync(path.join(tmp, id), { recursive: true });
      fs.writeFileSync(path.join(tmp, id, 'lowpoly.json'), JSON.stringify({ id }), 'utf8');
    }
    assert.equal(resolveGamesRoot(tmp), path.resolve(tmp));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveGamesRoot finds a real games root with markers or throws listing attempts', (t) => {
  let root;
  try {
    root = resolveGamesRoot(undefined);
  } catch {
    t.skip('external games sibling/outer repo not present in this checkout');
    return;
  }
  assert.ok(fs.existsSync(path.join(root, 'clash-royale', 'lowpoly.json')));
  assert.ok(fs.existsSync(path.join(root, 'boxhead', 'lowpoly.json')));
  assert.ok(fs.existsSync(path.join(root, 'random-dice', 'lowpoly.json')));
});

test('normalizeTrace keeps step order (never sorts)', () => {
  const t = { gameId: 'g', arm: 'native', steps: [
    { index: 0, name: 'b', action: 'click', ok: true },
    { index: 1, name: 'a', action: 'click', ok: true },
  ], pageErrors: [] };
  const n = normalizeTrace(t);
  assert.deepEqual(n.steps.map((s) => s.name), ['b', 'a']);
});
