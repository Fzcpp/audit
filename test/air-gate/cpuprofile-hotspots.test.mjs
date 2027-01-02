import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  aggregateSelfTime,
  topHotspots,
  compareProfiles,
  summarizeProfiles,
  analyzeDirectory,
  shortUrl,
} from '../../tools/air-gate/cpuprofile-hotspots.mjs';

const BASE_SHA = 'ab8841a04ba8dea0a0abfa7f72010018c4ba61b2';

function makeNode(id, functionName, url, lineNumber, children) {
  const n = { id, callFrame: { functionName, url, lineNumber, columnNumber: 0 }, hitCount: 0 };
  if (children) n.children = children;
  return n;
}

function buildTreeProfile() {
  return {
    startTime: 1000000,
    endTime: 1008000,
    nodes: [
      makeNode(1, '(root)', '', -1, [10, 30]),
      makeNode(10, 'update', 'http://localhost:8080/src/engine/loop.js', 12, [20]),
      makeNode(20, 'layout', 'file:///D:/repo/src/engine/layout.js', 40),
      makeNode(30, '(idle)', '', -1),
      makeNode(40, '(program)', '', -1),
    ],
    // B (layout, id 20) is a child of A (update, id 10) in the tree.
    // A must get 2000us (1000+1000), NOT B's 2000us on top of its own.
    samples: [10, 20, 10, 30],
    timeDeltas: [1000, 2000, 1000, 4000],
  };
}

test('exports pin exact function arities and BASE_SHA format', () => {
  assert.equal(typeof BASE_SHA, 'string');
  assert.equal(BASE_SHA.length, 40);
  assert.equal(aggregateSelfTime.length, 1);
  assert.equal(topHotspots.length, 2);
  assert.equal(compareProfiles.length, 3);
  assert.equal(analyzeDirectory.length, 2);
  assert.equal(summarizeProfiles.length, 1);
});

test('self-time attribution never double counts child time to parent', () => {
  const res = aggregateSelfTime(buildTreeProfile());
  assert.deepEqual(Object.keys(res), ['totalSamples', 'totalWallMs', 'byFunc']);
  assert.equal(res.totalSamples, 4);
  assert.equal(res.totalWallMs, 8);

  const a = res.byFunc.get('update@src/engine/loop.js:12');
  const b = res.byFunc.get('layout@src/engine/layout.js:40');
  const idle = res.byFunc.get('(idle)@:-1');
  assert.ok(a && b && idle);
  assert.deepEqual(Object.keys(a), ['key', 'functionName', 'url', 'lineNumber', 'selfUs', 'selfMs', 'sampleCount']);
  assert.equal(a.selfUs, 2000);
  assert.equal(a.selfMs, 2);
  assert.equal(a.sampleCount, 2);
  assert.equal(b.selfUs, 2000);
  assert.equal(b.selfMs, 2);
  assert.equal(b.sampleCount, 1);
  assert.equal(idle.selfMs, 4);

  // Summing selfMs across all buckets equals totalWallMs (partition, no overlap).
  let sumSelf = 0;
  for (const e of res.byFunc.values()) sumSelf += e.selfMs;
  assert.ok(Math.abs(sumSelf - res.totalWallMs) < 1e-9);

  const summary = summarizeProfiles(buildTreeProfile());
  assert.equal(summary.activeSelfMs, 4);
  assert.equal(summary.idleSelfMs, 4);
  assert.equal(summary.idleSharePct, 50);
});

test('topHotspots excludes idle/program/root, uses totalWallMs denominator, sorts deterministically', () => {
  const profile = buildTreeProfile();
  profile.nodes.push(makeNode(50, 'render', 'http://127.0.0.1:5555/demo/game.js?v=32', 3));
  profile.samples.push(50, 40);
  profile.timeDeltas.push(2000, 1000);
  profile.endTime = 1000000 + 11000;

  const top = topHotspots(profile, 2);
  assert.equal(top.length, 2);
  assert.deepEqual(Object.keys(top[0]), [
    'rank', 'key', 'functionName', 'url', 'lineNumber', 'selfMs', 'pctOfWall', 'sampleCount',
  ]);
  for (const r of top) {
    assert.notEqual(r.functionName, '(idle)');
    assert.notEqual(r.functionName, '(program)');
    assert.notEqual(r.functionName, '(root)');
  }
  // three-way tie at selfMs = 2ms: tie-break by key ascending ('layout...' < 'render...' < 'update...')
  assert.equal(top[0].functionName, 'layout');
  assert.equal(top[0].rank, 1);
  assert.equal(top[1].functionName, 'render');
  assert.equal(top[1].rank, 2);
  // denominator = totalWallMs = 11ms (includes idle 4ms + program 1ms)
  assert.ok(Math.abs(top[1].pctOfWall - (2 / 11) * 100) < 1e-9);

  const all = topHotspots(profile, 99);
  assert.equal(all[2].functionName, 'update');
  assert.equal(all.length, 3);
  assert.deepEqual(topHotspots(profile), topHotspots(profile, undefined));
  assert.equal(topHotspots(profile).length, 3);
});

test('delta fallback handles non-finite/<=0/missing timeDeltas and skips unknown node ids', () => {
  const profile = buildTreeProfile();
  profile.samples = [10, 20, 10, 30, 999];
  profile.timeDeltas = [2000, 0, Number.NaN, -50];
  profile.startTime = 0;
  profile.endTime = 5000;
  // fallback = (5000 - 0) / 5 samples = 1000us; only 4 valid node samples (999 skipped)
  // update gets [2000, NaN->1000] = 3000us; layout gets [0->1000] = 1000us; idle gets [-50->1000] = 1000us
  const res = aggregateSelfTime(profile);
  assert.equal(res.totalSamples, 4);
  assert.equal(res.totalWallMs, 5);
  assert.equal(res.byFunc.get('update@src/engine/loop.js:12').selfUs, 3000);

  const noDeltas = buildTreeProfile();
  delete noDeltas.timeDeltas;
  const r2 = aggregateSelfTime(noDeltas);
  // fallback = 8000 / 4 = 2000us per sample
  assert.equal(r2.byFunc.get('update@src/engine/loop.js:12').selfUs, 4000);
  assert.equal(r2.totalWallMs, 8);
});

test('shortUrl normalization handles file://, backslashes, query strings, src/ and crates/', () => {
  assert.equal(shortUrl('file:///D:/work/project/src/engine/render.js'), 'src/engine/render.js');
  assert.equal(shortUrl('http://localhost:1234/crates/core/src/kernel.rs'), 'crates/core/src/kernel.rs');
  assert.equal(shortUrl('http://127.0.0.1:56232/clash-royale/game/demo/game.js?v=32'), 'game.js');
  assert.equal(shortUrl('D:\\repo\\tools\\script.mjs'), 'script.mjs');
  assert.equal(shortUrl(''), '');
  assert.equal(shortUrl(undefined), '');
});

test('compareProfiles computes delta math, regression sort order, savings, and byFunctionName', () => {
  const dom = {
    startTime: 0,
    endTime: 10000,
    nodes: [
      makeNode(1, 'foo', 'http://h/demo/game.js', 10, [2]),
      makeNode(2, 'bar', 'http://h/demo/game.js', 20),
      makeNode(3, '(idle)', '', -1),
    ],
    samples: [1, 2, 3],
    timeDeltas: [4000, 3000, 3000],
  };
  const audit = {
    startTime: 0,
    endTime: 15000,
    nodes: [
      makeNode(1, 'foo', 'http://h/__engine/air-adapter.bundle.mjs', 500, [2, 4]),
      makeNode(2, 'foo', 'http://h/__engine/air-adapter.bundle.mjs', 600),
      makeNode(3, 'bar', 'http://h/__engine/air-adapter.bundle.mjs', 700),
      makeNode(4, '(idle)', '', -1),
    ],
    samples: [1, 2, 3, 4],
    timeDeltas: [5000, 3000, 1000, 1000],
  };

  const cmp = compareProfiles(dom, audit, 10);
  assert.deepEqual(Object.keys(cmp).sort(), [
    'auditTop', 'biggestRegressions', 'biggestSavings', 'byFunctionName', 'domTop', 'summary',
  ]);
  // Key matching: URLs differ (bundle vs game.js) so exact keys don't collide, regressions are pure additions.
  assert.ok(cmp.biggestRegressions.every((r) => r.deltaSelfMs === r.auditSelfMs - r.domSelfMs));

  // Build a key-matched pair to verify exact delta math + order.
  const dom2 = structuredClone(dom);
  const audit2 = structuredClone(audit);
  for (const p of [dom2, audit2]) {
    for (const n of p.nodes) n.callFrame.url = 'http://h/app.mjs';
  }
  dom2.nodes[0].callFrame.lineNumber = 10;
  dom2.nodes[1].callFrame.lineNumber = 20;
  audit2.nodes[0].callFrame.lineNumber = 10;
  audit2.nodes[1].callFrame.lineNumber = 10;
  audit2.nodes[2].callFrame.lineNumber = 20;

  const cmp2 = compareProfiles(dom2, audit2, 10);
  // foo@http key -> 'foo@app.mjs:10': dom 4000us=4ms, audit 5000+3000=8000us=8ms -> delta +4ms, +100%
  const reg0 = cmp2.biggestRegressions[0];
  assert.equal(reg0.key, 'foo@app.mjs:10');
  assert.equal(reg0.domSelfMs, 4);
  assert.equal(reg0.auditSelfMs, 8);
  assert.equal(reg0.deltaSelfMs, 4);
  assert.equal(reg0.deltaPct, 100);
  assert.deepEqual(Object.keys(reg0), [
    'key', 'functionName', 'url', 'lineNumber', 'domSelfMs', 'auditSelfMs', 'deltaSelfMs', 'deltaPct',
  ]);
  // bar@app.mjs:20: dom 3ms, audit 1ms -> delta -2ms -> savings
  assert.equal(cmp2.biggestSavings.length, 1);
  assert.equal(cmp2.biggestSavings[0].key, 'bar@app.mjs:20');
  assert.equal(cmp2.biggestSavings[0].deltaSelfMs, -2);

  // byFunctionName merges foo@app.mjs:10 and foo@app.mjs:20 (or distinct lines) by functionName
  const cmp3 = compareProfiles(dom, audit, 10);
  const fooRow = cmp3.byFunctionName.find((r) => r.functionName === 'foo');
  assert.ok(fooRow);
  assert.equal(fooRow.domSelfMs, 4);
  assert.equal(fooRow.auditSelfMs, 8);
  assert.equal(fooRow.deltaSelfMs, 4);
  assert.equal(fooRow.deltaPct, 100);

  // Tie-break check: equal deltaSelfMs sorted by key ascending
  const tieDom = {
    startTime: 0, endTime: 4000,
    nodes: [makeNode(1, 'bFn', 'http://h/z.js', 1), makeNode(2, 'aFn', 'http://h/z.js', 1)],
    samples: [1, 2], timeDeltas: [2000, 2000],
  };
  const tieAudit = {
    startTime: 0, endTime: 8000,
    nodes: [makeNode(1, 'bFn', 'http://h/z.js', 1), makeNode(2, 'aFn', 'http://h/z.js', 1)],
    samples: [1, 2], timeDeltas: [4000, 4000],
  };
  const tieCmp = compareProfiles(tieDom, tieAudit, 5);
  assert.equal(tieCmp.biggestRegressions[0].key, 'aFn@z.js:1');
  assert.equal(tieCmp.biggestRegressions[1].key, 'bFn@z.js:1');
});

test('deltaPct is null when domSelfMs is 0 and auditSelfMs > 0 (JSON-safe)', () => {
  const dom = { startTime: 0, endTime: 1000, nodes: [makeNode(1, 'a', 'http://h/a.js', 1)], samples: [1], timeDeltas: [1000] };
  const audit = {
    startTime: 0,
    endTime: 2000,
    nodes: [makeNode(1, 'a', 'http://h/a.js', 1), makeNode(2, 'brandNew', 'http://h/b.js', 2)],
    samples: [1, 2],
    timeDeltas: [500, 1500],
  };
  const cmp = compareProfiles(dom, audit, 5);
  const brandNew = cmp.biggestRegressions.find((r) => r.functionName === 'brandNew');
  assert.ok(brandNew);
  assert.equal(brandNew.domSelfMs, 0);
  assert.equal(brandNew.deltaPct, null);
  assert.doesNotThrow(() => JSON.stringify(cmp));
});

test('invalid profiles throw TypeError with code INVALID_CPU_PROFILE (no catch fallback)', () => {
  const badInputs = [null, undefined, 42, 'x', [], {}, { nodes: [] }, { samples: [] }, { nodes: 'bad', samples: [] }];
  for (const bad of badInputs) {
    assert.throws(
      () => aggregateSelfTime(bad),
      (err) => err instanceof TypeError && err.code === 'INVALID_CPU_PROFILE',
    );
    assert.throws(
      () => topHotspots(bad, 5),
      (err) => err instanceof TypeError && err.code === 'INVALID_CPU_PROFILE',
    );
    assert.throws(
      () => compareProfiles(bad, buildTreeProfile(), 5),
      (err) => err instanceof TypeError && err.code === 'INVALID_CPU_PROFILE',
    );
  }
});

test('mutation negative: scaling deltas or shifting samples changes attribution and ranking as predicted', () => {
  const base = buildTreeProfile();
  // Give layout (child B) 3ms so ranking is layout(3ms) > update(2ms)
  base.samples = [10, 20, 10, 30, 20];
  base.timeDeltas = [1000, 3000, 1000, 1000, 0]; // 0 -> fallback (8000/5=1600us)
  const baseTop = topHotspots(base, 10);
  assert.equal(baseTop[0].functionName, 'layout');

  // Mutation 1: scale update's timeDeltas by 10x -> update overtakes layout
  const scaled = structuredClone(base);
  scaled.timeDeltas[0] = 10000;
  scaled.timeDeltas[2] = 10000;
  const scaledTop = topHotspots(scaled, 10);
  assert.equal(scaledTop[0].functionName, 'update');
  const aSelf = aggregateSelfTime(scaled).byFunc.get('update@src/engine/loop.js:12').selfMs;
  assert.ok(Math.abs(aSelf - 20) < 1e-9);

  // Mutation 2: shift samples assignment (relabel node 10 -> node 20) moves time from update to layout
  const shifted = structuredClone(base);
  shifted.samples = shifted.samples.map((id) => (id === 10 ? 20 : id));
  const shiftedAgg = aggregateSelfTime(shifted);
  assert.equal(shiftedAgg.byFunc.get('update@src/engine/loop.js:12'), undefined);
  assert.ok(Math.abs(shiftedAgg.byFunc.get('layout@src/engine/layout.js:40').selfMs - (3000 + 2000 + 1600) / 1000) < 1e-9);
});

test('analyzeDirectory pairs <prefix>-audit / <prefix>-dom and produces byte-identical output on temp dir', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpuprof-hotspots-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  fs.writeFileSync(path.join(tmp, 'alpha-audit.cpuprofile.json'), JSON.stringify(buildTreeProfile()));
  fs.writeFileSync(path.join(tmp, 'alpha-dom.cpuprofile.json'), JSON.stringify({
    startTime: 0,
    endTime: 5000,
    nodes: [makeNode(10, 'update', 'http://h/src/engine/loop.js', 12), makeNode(20, 'layout', 'http://h/src/engine/layout.js', 40)],
    samples: [10, 20, 10],
    timeDeltas: [1000, 1000, 1000],
  }));
  fs.writeFileSync(path.join(tmp, 'solo.cpuprofile.json'), JSON.stringify(buildTreeProfile()));
  fs.writeFileSync(path.join(tmp, 'notes.txt'), 'ignored');

  const r1 = analyzeDirectory(tmp, 5);
  const r2 = analyzeDirectory(tmp, 5);
  assert.equal(JSON.stringify(r1), JSON.stringify(r2));
  assert.equal(r1.pairs.length, 1);
  assert.equal(r1.pairs[0].game, 'alpha');
  assert.deepEqual(r1.pairs[0].auditTop.map((r) => r.functionName), ['layout', 'update']);
  const layoutReg = r1.pairs[0].biggestRegressions.find((r) => r.key === 'layout@src/engine/layout.js:40');
  assert.ok(layoutReg);
  assert.equal(layoutReg.domSelfMs, 1);
  assert.equal(layoutReg.auditSelfMs, 2);
  assert.equal(layoutReg.deltaSelfMs, 1);
  assert.equal(r1.unpaired.length, 1);
  assert.equal(r1.unpaired[0].file, 'solo.cpuprofile.json');

  assert.throws(
    () => analyzeDirectory(path.join(tmp, 'does-not-exist'), 5),
    (err) => err.code === 'INVALID_PROFILE_DIR',
  );
});
