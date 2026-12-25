import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { validateOptInConfig, resolveComponentOptIn } from '../../src/opt-in/config.mjs';
import { openTemplateDescriptors } from '../../src/ir-loader/load-template.mjs';
import {
  GAME_PLAN_STATIC_ONLY_STATEMENT,
  GAME_PLAN_VERSION,
  planGameOptInConfig,
} from '../../tools/opt-in-planner/game-plan-core.mjs';
import { AUDIT_ROOT, runCli } from '../../tools/opt-in-planner/run-opt-in-planner.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CORE_PATH = path.resolve(TEST_DIR, '..', '..', 'tools', 'opt-in-planner', 'game-plan-core.mjs');
const CLI_PATH = path.resolve(TEST_DIR, '..', '..', 'tools', 'opt-in-planner', 'run-opt-in-planner.mjs');
const M0A_PATH = path.join(AUDIT_ROOT, 'reports', 'm0a', 'm0a-results.json');
const MANIFEST_PATH = path.join(AUDIT_ROOT, 'reports', 'compiled-ir', 'manifest.json');
const REAL_GAMES = ['clash-royale', 'boxhead'];

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function m0bPath(gameId) {
  return path.join(AUDIT_ROOT, 'reports', 'm0b', `runtime-${gameId}.json`);
}

function hasRealFixtures() {
  if (!fs.existsSync(M0A_PATH) || !fs.existsSync(MANIFEST_PATH)) return false;
  return REAL_GAMES.every((gid) => fs.existsSync(m0bPath(gid)));
}

function loadRealGameInputs(gameId) {
  const m0aReport = readJson(M0A_PATH);
  const m0bReports = [readJson(m0bPath(gameId))];
  const manifest = readJson(MANIFEST_PATH);
  const game = manifest.games.find((g) => g.gameId === gameId);
  assert.ok(game && typeof game.file === 'string', `${gameId} 应在 reports/compiled-ir/manifest.json 中`);
  const binPath = path.resolve(path.dirname(MANIFEST_PATH), game.file);
  const templateDescriptors = { [gameId]: openTemplateDescriptors(fs.readFileSync(binPath)) };
  return { gameId, m0aReport, m0bReports, manifest, templateDescriptors };
}

function fixtureTemplate(sourceId, variantKey, slots) {
  return {
    templateSourceId: sourceId,
    variantKey,
    gameId: 'clash-royale',
    defaultBytes: { f32: [0, 0, 0, 0], u32: [0, 0], u16: [1], u8: [] },
    slots,
  };
}

function makeFixtureInput(overrides = {}) {
  const tplA = fixtureTemplate('src/a.ts:1:1', 'default', [
    { name: 'Hp_0', type: 'progress', targetType: 'f32', byteOffset: 0, slotFlags: 0, min: 0, max: 1 },
    { name: 'Txt_0', type: 'text', targetType: 'f32', byteOffset: 4, slotFlags: 0 },
  ]);
  const tplB = fixtureTemplate('src/b.ts:2:2', 'default', [
    { name: 'Vis_0', type: 'visibility', targetType: 'u16', byteOffset: 0, slotFlags: 0 },
  ]);
  const m0aReport = {
    schemaVersion: 1,
    games: [
      {
        id: 'clash-royale',
        topTemplates: [
          { templateSourceId: 'src/a.ts:1:1', componentShapeKey: 'cs_a', estimatedNodes: 20, estimatedInstances: 2, slotTotal: 2 },
          { templateSourceId: 'src/b.ts:2:2', componentShapeKey: 'cs_b', estimatedNodes: 5, estimatedInstances: 1, slotTotal: 1 },
        ],
        childTemplates: [],
      },
    ],
  };
  const m0bReport = {
    schemaVersion: 1,
    game: 'clash-royale',
    samplingScope: { flowOk: true, caveats: ['fixture caveat: 单次运行'] },
    attribution: {
      templateGroups: [
        {
          componentShapeKey: 'cs_a',
          templateSourceIds: ['src/a.ts:1:1'],
          runtimeNodes: 10,
          runtimeInstances: 5,
          runtimeInstancesByTier: { exactComponent: 3, componentExtension: 2 },
        },
        {
          componentShapeKey: 'cs_b',
          templateSourceIds: ['src/b.ts:2:2'],
          runtimeNodes: 2,
          runtimeInstances: 1,
          runtimeInstancesByTier: { exactComponent: 1, componentExtension: 0 },
        },
      ],
    },
  };
  return {
    gameId: 'clash-royale',
    m0aReport,
    m0bReports: [m0bReport],
    templates: [tplA, tplB],
    ...overrides,
  };
}

test('G1. 真实只读 reports/m0a + reports/m0b：clash-royale / boxhead 生成游戏级静态计划且通过 validateOptInConfig', (t) => {
  if (!hasRealFixtures()) {
    t.skip('本环境缺少 reports/m0a、reports/m0b 或 reports/compiled-ir 只读夹具');
    return;
  }
  for (const gameId of REAL_GAMES) {
    const inputs = loadRealGameInputs(gameId);
    const plan = planGameOptInConfig(inputs);

    assert.equal(plan.report.gamePlan.version, GAME_PLAN_VERSION);
    assert.equal(plan.report.gameId, gameId);
    assert.equal(plan.config.gameId, gameId);
    assert.equal(plan.config.enabled, true);
    assert.ok(plan.config.enabledGames.includes(gameId));

    const validated = validateOptInConfig(plan.config);
    assert.deepEqual(validated, plan.config);

    const entries = Object.entries(plan.config.components);
    assert.ok(entries.length >= 1, `${gameId} 至少规划出一个组件`);
    assert.equal(plan.report.summary.plannedComponentCount, entries.length);
    assert.ok(plan.report.summary.mappedSlotCount > 0, `${gameId} 应映射真实槽位`);
    for (const [componentKey, entry] of entries) {
      assert.equal(typeof entry.templateId, 'string');
      assert.ok(entry.templateId.startsWith('air1:'), `${gameId}/${componentKey} templateId 应为真实 AIR1 运行时 ID: ${entry.templateId}`);
      assert.ok(!entry.templateId.includes('\\') && !/^[A-Za-z]:/.test(entry.templateId), 'templateId 不泄漏绝对路径');
      assert.ok(entry.slots.length > 0, `${gameId}/${componentKey} 应至少映射一个真实槽位`);
      for (const spec of entry.slots) {
        assert.notEqual(spec.type, 'image', `${gameId}/${componentKey}: M154 拒收 type:'image'，config.slots 不得发出`);
      }
      const resolved = resolveComponentOptIn(validated, gameId, componentKey);
      assert.equal(resolved.engaged, true);
      assert.equal(resolved.mode, entry.mode);
    }

    const imageUnmapped = plan.report.unmappedSlots.filter((u) => u.reasonCode === 'engine-unsupported-image-slot');
    if (gameId === 'clash-royale') {
      assert.ok(imageUnmapped.length >= 1, 'clash-royale：image 槽应如实记入 unmappedSlots 而非 config.slots');
      assert.equal(imageUnmapped.every((u) => u.type === 'image'), true);
    } else {
      assert.equal(imageUnmapped.length, 0, 'boxhead 真实描述符无 image 槽');
    }

    const ranking = plan.report.gamePlan.ranking;
    assert.equal(ranking.length, entries.length);
    for (let i = 1; i < ranking.length; i += 1) {
      assert.ok(ranking[i - 1].runtimeNodes >= ranking[i].runtimeNodes, 'ranking 按 runtimeNodes 降序');
    }
    for (const row of ranking) {
      assert.ok(row.runtimeNodes > 0 || row.runtimeInstances > 0, `${gameId}/${row.componentKey} 必须来自 M0b 运行时观测证据`);
      assert.equal(typeof row.templateSourceId, 'string');
    }
    assert.equal(plan.report.gamePlan.sources.templateDescriptors.available, true);
    assert.equal(plan.report.gamePlan.selection.strategy, 'm0b-runtime-observed');

    const serialized = JSON.stringify(plan);
    assert.equal(serialized.includes('D:\\\\'), false, '输出不得泄漏本机绝对路径');
    assert.equal(serialized.includes('D:/'), false, '输出不得泄漏本机绝对路径');

    // 确定性：同输入连续两次字节级一致
    assert.equal(JSON.stringify(planGameOptInConfig(loadRealGameInputs(gameId))), serialized);
  }
});

test('G2. CLI --game-plan 端到端：退出码 0、输出到临时目录、与核心 API 字节一致、只读 reports 与 games 不变', (t) => {
  if (!hasRealFixtures()) {
    t.skip('本环境缺少 reports/m0a、reports/m0b 或 reports/compiled-ir 只读夹具');
    return;
  }
  const watchFiles = [M0A_PATH, ...REAL_GAMES.map(m0bPath)];
  const reportsM0aDir = path.join(AUDIT_ROOT, 'reports', 'm0a');
  const reportsM0bDir = path.join(AUDIT_ROOT, 'reports', 'm0b');
  const gamesDir = path.resolve(AUDIT_ROOT, '..', 'games');
  if (fs.existsSync(gamesDir)) {
    for (const gid of fs.readdirSync(gamesDir).sort()) {
      const lowpoly = path.join(gamesDir, gid, 'lowpoly.json');
      if (fs.existsSync(lowpoly)) watchFiles.push(lowpoly);
    }
  }
  const beforeHashes = new Map(watchFiles.map((p) => [p, sha256File(p)]));
  const beforeM0aList = fs.readdirSync(reportsM0aDir).sort();
  const beforeM0bList = fs.readdirSync(reportsM0bDir).sort();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'optin-game-plan-e2e-'));
  try {
    for (const gameId of REAL_GAMES) {
      const outPath = path.join(tmpDir, `${gameId}-plan.json`);
      const run = spawnSync(process.execPath, [CLI_PATH, '--game-plan', gameId, '--out', outPath], { encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stderr, /\[opt-in-planner\] 已写出 \d+ 个组件/);
      assert.equal(fs.existsSync(outPath), true);

      const fromDisk = readJson(outPath);
      assert.doesNotThrow(() => validateOptInConfig(fromDisk.config));
      const corePlan = planGameOptInConfig(loadRealGameInputs(gameId));
      assert.equal(JSON.stringify(fromDisk), JSON.stringify(corePlan), `${gameId}: CLI --out 与核心 API 输出字节级一致`);

      const stdoutRun = spawnSync(process.execPath, [CLI_PATH, '--game-plan', gameId], { encoding: 'utf8' });
      assert.equal(stdoutRun.status, 0, stdoutRun.stderr);
      assert.equal(stdoutRun.stdout, fs.readFileSync(outPath, 'utf8'), `${gameId}: stdout 与 --out 文件字节级一致`);

      const runCliOutcome = runCli(['--game-plan', gameId], {
        stdout: () => {},
        stderr: () => {},
      });
      assert.equal(runCliOutcome.exitCode, 0);
      assert.equal(JSON.stringify(runCliOutcome.result), JSON.stringify(corePlan));
    }

    const protectedOut = path.join(AUDIT_ROOT, 'reports', 'm0a', 'game-plan-should-not-exist.json');
    const protectedRun = spawnSync(process.execPath, [CLI_PATH, '--game-plan', 'boxhead', '--out', protectedOut], { encoding: 'utf8' });
    assert.notEqual(protectedRun.status, 0);
    assert.match(protectedRun.stderr, /受保护/);
    assert.equal(fs.existsSync(protectedOut), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  for (const [filePath, hash] of beforeHashes) {
    assert.equal(sha256File(filePath), hash, `${filePath} 不得被游戏级计划测试修改`);
  }
  assert.deepEqual(fs.readdirSync(reportsM0aDir).sort(), beforeM0aList, 'reports/m0a 文件列表不得变化');
  assert.deepEqual(fs.readdirSync(reportsM0bDir).sort(), beforeM0bList, 'reports/m0b 文件列表不得变化');
});

test('G3. 确定性与乱序稳健：M0a/M0b 数组顺序扰动与重复运行输出字节级一致', (t) => {
  const base = makeFixtureInput();
  const reference = JSON.stringify(planGameOptInConfig(base));
  const permuted = makeFixtureInput({
    m0aReport: {
      schemaVersion: 1,
      games: [
        {
          id: 'clash-royale',
          topTemplates: [...base.m0aReport.games[0].topTemplates].reverse(),
          childTemplates: [],
        },
      ],
    },
    m0bReports: [
      {
        ...base.m0bReports[0],
        attribution: { templateGroups: [...base.m0bReports[0].attribution.templateGroups].reverse() },
      },
    ],
  });
  assert.equal(JSON.stringify(planGameOptInConfig(permuted)), reference, '夹具乱序后输出字节级一致');
  assert.equal(JSON.stringify(planGameOptInConfig(base)), reference, '重复运行字节级一致');

  if (hasRealFixtures()) {
    for (const gameId of REAL_GAMES) {
      const inputs = loadRealGameInputs(gameId);
      const realRef = JSON.stringify(planGameOptInConfig(inputs));
      const shuffledM0a = {
        ...inputs.m0aReport,
        games: inputs.m0aReport.games.map((g) => (g.id === gameId
          ? {
            ...g,
            topTemplates: Array.isArray(g.topTemplates) ? [...g.topTemplates].reverse() : g.topTemplates,
            childTemplates: Array.isArray(g.childTemplates) ? [...g.childTemplates].reverse() : g.childTemplates,
          }
          : g)),
      };
      const shuffledM0b = {
        ...inputs.m0bReports[0],
        attribution: {
          ...inputs.m0bReports[0].attribution,
          templateGroups: [...inputs.m0bReports[0].attribution.templateGroups].reverse(),
        },
      };
      const got = planGameOptInConfig({ ...inputs, m0aReport: shuffledM0a, m0bReports: [shuffledM0b] });
      assert.equal(JSON.stringify(got), realRef, `${gameId}: 真实报告乱序后输出字节级一致`);
    }
  }
});

test('G4. 未知 gameId 拒绝（核心 API / runCli / CLI 进程）；--game-plan 与 --candidates/--builtin-example/--mode/--no-m0b 互斥', () => {
  const base = makeFixtureInput();
  assert.throws(() => planGameOptInConfig({ ...base, gameId: 'unknown-game-xyz' }), /未知 gameId|KNOWN_GAME_IDS/);
  assert.throws(() => planGameOptInConfig({ ...base, gameId: undefined }), /gameId/);
  assert.throws(() => planGameOptInConfig({ ...base, gameId: 123 }), /gameId/);
  assert.throws(() => planGameOptInConfig({ ...base, gameId: 'brick-breaker' }, { gameId: 'unknown-game-xyz' }), /未知 gameId|KNOWN_GAME_IDS/);

  const unknownAuditRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'optin-game-plan-unknown-'));
  try {
    assert.throws(() => runCli(['--game-plan', 'not-a-game'], {
      auditRoot: unknownAuditRoot,
      stdout: () => {},
      stderr: () => {},
    }), /未知 gameId|KNOWN_GAME_IDS/);
  } finally {
    fs.rmSync(unknownAuditRoot, { recursive: true, force: true });
  }

  const cliUnknown = spawnSync(process.execPath, [CLI_PATH, '--game-plan', 'not-a-game'], { encoding: 'utf8' });
  assert.notEqual(cliUnknown.status, 0, '未知 gameId 必须非零退出');
  assert.match(cliUnknown.stderr, /未知 gameId|KNOWN_GAME_IDS/);
  assert.equal(cliUnknown.stdout.trim(), '', '未知 gameId 不得写出任何 JSON');

  const quietIo = { stdout: () => {}, stderr: () => {} };
  assert.throws(() => runCli(['--game-plan', 'clash-royale', '--candidates', '[]'], quietIo), /相互排斥|互斥|不能与.*--candidates|--game-plan/);
  assert.throws(() => runCli(['--game-plan', 'clash-royale', '--builtin-example', 'clash-royale'], quietIo), /相互排斥|互斥|不能与.*--builtin-example|--game-plan/);
  assert.throws(() => runCli(['--game-plan', 'clash-royale', '--mode', 'ir'], quietIo), /相互排斥|互斥|--mode/);
  assert.throws(() => runCli(['--game-plan', 'clash-royale', '--mode', 'auto'], quietIo), /相互排斥|互斥|--mode/);
  assert.throws(() => runCli(['--game-plan', 'clash-royale', '--no-m0b'], quietIo), /相互排斥|互斥|--no-m0b/);
});

test('G5. 组件缺失拒绝：M0b templateGroups 为空/无 templateSourceIds/全部无法映射时拒绝生成空配置', () => {
  const base = makeFixtureInput();

  const emptyGroups = makeFixtureInput({
    m0bReports: [{ ...base.m0bReports[0], attribution: { templateGroups: [] } }],
  });
  assert.throws(() => planGameOptInConfig(emptyGroups), /组件缺失/);

  const noSourceIds = makeFixtureInput({
    m0bReports: [{
      ...base.m0bReports[0],
      attribution: { templateGroups: [{ componentShapeKey: 'cs_a', templateSourceIds: [], runtimeNodes: 5, runtimeInstances: 2 }] },
    }],
  });
  assert.throws(() => planGameOptInConfig(noSourceIds), /组件缺失/);

  const missingTemplateGroups = makeFixtureInput({
    m0bReports: [{ ...base.m0bReports[0], attribution: {} }],
  });
  assert.throws(() => planGameOptInConfig(missingTemplateGroups), /templateGroups|组件缺失/);

  const noMatch = makeFixtureInput({
    templates: [
      fixtureTemplate('src/other.ts:9:9', 'default', [
        { name: 'Hp_0', type: 'progress', targetType: 'f32', byteOffset: 0, slotFlags: 0 },
      ]),
    ],
  });
  assert.throws(() => planGameOptInConfig(noMatch), /组件缺失/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'optin-game-plan-missing-components-'));
  try {
    const m0aPath = path.join(tmpDir, 'm0a.json');
    const m0bEmptyPath = path.join(tmpDir, 'm0b-empty.json');
    fs.writeFileSync(m0aPath, JSON.stringify(base.m0aReport), 'utf8');
    fs.writeFileSync(m0bEmptyPath, JSON.stringify(emptyGroups.m0bReports[0]), 'utf8');
    const fail = spawnSync(process.execPath, [
      CLI_PATH,
      '--game-plan', 'clash-royale',
      '--m0a-report', m0aPath,
      '--m0b-report', m0bEmptyPath,
    ], { encoding: 'utf8' });
    assert.notEqual(fail.status, 0, '组件缺失必须非零退出');
    assert.match(fail.stderr, /组件缺失/);
    assert.equal(fail.stdout.trim(), '', '组件缺失不得输出伪造配置');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('G6. 夹具缺失诚实报错：缺 M0a/M0b 报告、报告缺目标游戏数据、显式路径/manifest/引用 .air1 不存在均明确报错且不写输出', () => {
  const base = makeFixtureInput();
  assert.throws(() => planGameOptInConfig({ ...base, m0aReport: undefined }), /夹具缺失.*M0a/);
  assert.throws(() => planGameOptInConfig({ ...base, m0aReport: null }), /夹具缺失.*M0a/);
  assert.throws(() => planGameOptInConfig({ ...base, m0aReport: { schemaVersion: 1, games: [] } }), /夹具缺失.*M0a/);
  assert.throws(() => planGameOptInConfig({
    ...base,
    m0aReport: { schemaVersion: 1, games: [{ id: 'boxhead', topTemplates: [], childTemplates: [] }] },
  }), /夹具缺失.*M0a/);

  assert.throws(() => planGameOptInConfig({ ...base, m0bReports: undefined }), /夹具缺失.*M0b/);
  assert.throws(() => planGameOptInConfig({ ...base, m0bReports: [] }), /夹具缺失.*M0b/);
  assert.throws(() => planGameOptInConfig({ ...base, m0bReports: [{ ...base.m0bReports[0], game: 'boxhead' }] }), /夹具缺失.*M0b/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'optin-game-plan-fixture-missing-'));
  try {
    const quietIo = { stdout: () => {}, stderr: () => {} };

    assert.throws(() => runCli(['--game-plan', 'clash-royale'], { ...quietIo, auditRoot: tmpDir }), /夹具缺失.*M0a/);

    const m0aPath = path.join(tmpDir, 'm0a.json');
    fs.writeFileSync(m0aPath, JSON.stringify(base.m0aReport), 'utf8');
    assert.throws(
      () => runCli(['--game-plan', 'clash-royale', '--m0a-report', m0aPath], { ...quietIo, auditRoot: tmpDir }),
      /夹具缺失.*M0b/,
    );
    assert.throws(
      () => runCli(['--game-plan', 'clash-royale', '--m0a-report', path.join(tmpDir, 'nope-m0a.json')], { ...quietIo, auditRoot: tmpDir }),
      /夹具缺失.*M0a/,
    );

    const m0bPath = path.join(tmpDir, 'm0b.json');
    fs.writeFileSync(m0bPath, JSON.stringify(base.m0bReports[0]), 'utf8');
    assert.throws(
      () => runCli(['--game-plan', 'clash-royale', '--m0a-report', m0aPath, '--m0b-report', path.join(tmpDir, 'nope-m0b.json')], { ...quietIo, auditRoot: tmpDir }),
      /夹具缺失.*M0b/,
    );

    const missingManifestPath = path.join(tmpDir, 'nope-manifest.json');
    const missingLk2Path = path.join(tmpDir, 'nope-lk2-manifest.json');
    assert.throws(
      () => runCli([
        '--game-plan', 'clash-royale',
        '--m0a-report', m0aPath, '--m0b-report', m0bPath,
        '--manifest', missingManifestPath,
      ], { ...quietIo, auditRoot: tmpDir }),
      /夹具缺失.*manifest/,
      '显式 --manifest 文件不存在应报夹具缺失',
    );
    assert.throws(
      () => runCli([
        '--game-plan', 'clash-royale',
        '--m0a-report', m0aPath, '--m0b-report', m0bPath,
        '--lk2-manifest', missingLk2Path,
      ], { ...quietIo, auditRoot: tmpDir }),
      /夹具缺失.*lk2/,
      '显式 --lk2-manifest 文件不存在应报夹具缺失',
    );
    for (const [flag, missingPath, label] of [
      ['--manifest', missingManifestPath, 'manifest'],
      ['--lk2-manifest', missingLk2Path, 'lk2-manifest'],
    ]) {
      const missingFlagRun = spawnSync(process.execPath, [
        CLI_PATH,
        '--game-plan', 'clash-royale',
        '--m0a-report', m0aPath,
        '--m0b-report', m0bPath,
        flag, missingPath,
      ], { encoding: 'utf8' });
      assert.notEqual(missingFlagRun.status, 0, `${label} 文件不存在必须非零退出`);
      assert.match(missingFlagRun.stderr, /夹具缺失/, `${label} 缺失 stderr 应含夹具缺失`);
      assert.equal(missingFlagRun.stdout.trim(), '', `${label} 缺失不得输出任何 JSON`);
    }

    const badManifestPath = path.join(tmpDir, 'manifest-missing-bin.json');
    fs.writeFileSync(badManifestPath, JSON.stringify({
      schemaVersion: 'compiled-ir-manifest-1',
      games: [{ gameId: 'clash-royale', file: 'bin/missing-clash.air1' }],
    }), 'utf8');
    const badLk2Path = path.join(tmpDir, 'lk2-missing-bin.json');
    fs.writeFileSync(badLk2Path, JSON.stringify({
      schemaVersion: 'lk2-prebake-manifest-1',
      binaries: [{ file: 'bin/missing-lk2.air1' }],
    }), 'utf8');
    for (const [flag, manifestPath, binName, label] of [
      ['--manifest', badManifestPath, 'missing-clash.air1', 'manifest 引用 .air1'],
      ['--lk2-manifest', badLk2Path, 'missing-lk2.air1', 'lk2-manifest 引用 .air1'],
    ]) {
      const outPathForMissingBin = path.join(tmpDir, `should-not-exist-${binName}.json`);
      const missingBinRun = spawnSync(process.execPath, [
        CLI_PATH,
        '--game-plan', 'clash-royale',
        '--m0a-report', m0aPath,
        '--m0b-report', m0bPath,
        flag, manifestPath,
        '--out', outPathForMissingBin,
      ], { encoding: 'utf8' });
      assert.notEqual(missingBinRun.status, 0, `${label} 缺失 .air1 必须非零退出（不得静默降级 M0a 占位）`);
      assert.match(missingBinRun.stderr, /夹具缺失/, `${label} 缺失 .air1 应报夹具缺失`);
      assert.match(missingBinRun.stderr, new RegExp(binName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `${label} 错误应指明缺失文件名`);
      assert.equal(missingBinRun.stdout.trim(), '', `${label} 缺失 .air1 不得输出任何 JSON`);
      assert.equal(fs.existsSync(outPathForMissingBin), false, `${label} 缺失 .air1 不得落盘输出`);
    }

    const outPath = path.join(tmpDir, 'should-not-exist.json');
    const fail = spawnSync(process.execPath, [
      CLI_PATH,
      '--game-plan', 'clash-royale',
      '--m0a-report', path.join(tmpDir, 'missing-m0a.json'),
      '--m0b-report', m0bPath,
      '--out', outPath,
    ], { encoding: 'utf8' });
    assert.notEqual(fail.status, 0);
    assert.match(fail.stderr, /夹具缺失/);
    assert.equal(fail.stdout.trim(), '');
    assert.equal(fs.existsSync(outPath), false, '夹具缺失不得落盘任何输出');

    assert.throws(
      () => runCli(['--game-plan', 'not-a-game'], { ...quietIo, auditRoot: tmpDir }),
      /未知 gameId|KNOWN_GAME_IDS/,
      '未知 gameId 优先于夹具缺失报错',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('G7. 仅 M0a+M0b（无模板描述符夹具）仍生成合法计划并如实标注未映射槽位；--m0a-report/--m0b-report 夹具文件可端到端跑通', () => {
  const base = makeFixtureInput();
  const plan = planGameOptInConfig({
    gameId: 'clash-royale',
    m0aReport: base.m0aReport,
    m0bReports: base.m0bReports,
  });
  assert.doesNotThrow(() => validateOptInConfig(plan.config));
  assert.equal(plan.config.gameId, 'clash-royale');
  assert.equal(plan.report.gamePlan.sources.templateDescriptors.available, false);
  assert.equal(plan.report.gamePlan.selection.templateMapping, 'm0a-derived-template-ids');
  assert.equal(plan.report.summary.mappedSlotCount, 0);
  const entries = Object.entries(plan.config.components);
  assert.equal(entries.length, 2);
  for (const [key, entry] of entries) {
    assert.equal(entry.mode, 'reconcile');
    assert.equal(entry.l1Allowed, false);
    assert.deepEqual(entry.slots, []);
    assert.ok(entry.templateId.startsWith('m0a:'), `${key} templateId 应为 M0a 派生 ID: ${entry.templateId}`);
  }
  assert.equal(plan.report.evidenceScope.realGameChromeDualRun, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'optin-game-plan-fixtures-'));
  try {
    const m0aPath = path.join(tmpDir, 'm0a.json');
    const m0bPath = path.join(tmpDir, 'm0b.json');
    const outPath = path.join(tmpDir, 'plan.json');
    fs.writeFileSync(m0aPath, JSON.stringify(base.m0aReport), 'utf8');
    fs.writeFileSync(m0bPath, JSON.stringify(base.m0bReports[0]), 'utf8');
    const outcome = runCli([
      '--game-plan', 'clash-royale',
      '--m0a-report', m0aPath,
      '--m0b-report', m0bPath,
      '--out', outPath,
    ], { auditRoot: tmpDir, stdout: () => {}, stderr: () => {} });
    assert.equal(outcome.exitCode, 0);
    const fromDisk = readJson(outPath);
    assert.doesNotThrow(() => validateOptInConfig(fromDisk.config));
    assert.equal(JSON.stringify(fromDisk), JSON.stringify(plan), '夹具端到端输出与核心 API 字节级一致');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('G8. 诚实口径：报告明确静态计划边界，不伪造真游戏双跑或硬门通过结论', () => {
  const base = makeFixtureInput();
  const plan = planGameOptInConfig(base);
  const ev = plan.report.evidenceScope;
  assert.equal(ev.kind, 'static-plan-only');
  assert.equal(ev.staticPlanOnly, true);
  assert.equal(ev.realGameChromeDualRun, false);
  assert.equal(ev.browserVerified, false);
  assert.equal(ev.hardGateEvaluated, false);
  assert.equal(ev.hardGateClaim, 'none');
  assert.equal(ev.statement, GAME_PLAN_STATIC_ONLY_STATEMENT);
  assert.match(ev.statement, /未/);
  assert.match(ev.statement, /不代表/);

  const serialized = JSON.stringify(plan);
  for (const forbidden of ['dualRunPassed', 'hardGatePassed', 'p0Passed']) {
    assert.equal(serialized.includes(forbidden), false, `报告不得出现伪造门结论字段 ${forbidden}`);
  }
  assert.equal(/"windowValid"\s*:\s*true/.test(serialized), false, '报告不得给出 windowValid=true 结论');
  assert.equal(plan.report.gamePlan.sources.m0b.allFlowOk, true);
  assert.equal(plan.report.gamePlan.sources.m0b.caveatCount, 1);
  assert.equal(plan.report.gamePlan.sources.templateDescriptors.available, true);

  const missingScopeBase = makeFixtureInput();
  const missingScopePlan = planGameOptInConfig({
    ...missingScopeBase,
    m0bReports: [{ ...missingScopeBase.m0bReports[0], samplingScope: undefined }],
  });
  assert.equal(missingScopePlan.report.gamePlan.sources.m0b.allFlowOk, false, 'M0b 报告缺少 samplingScope 时不得乐观报告 allFlowOk=true');
  assert.equal(missingScopePlan.report.gamePlan.sources.m0b.caveatCount, 0);

  const missingFlowOkBase = makeFixtureInput();
  const missingFlowOkPlan = planGameOptInConfig({
    ...missingFlowOkBase,
    m0bReports: [{ ...missingFlowOkBase.m0bReports[0], samplingScope: { caveats: ['只有 caveat 没有 flowOk'] } }],
  });
  assert.equal(missingFlowOkPlan.report.gamePlan.sources.m0b.allFlowOk, false, 'samplingScope.flowOk 未显式为 true 时 allFlowOk 必须为 false');
  assert.equal(missingFlowOkPlan.report.gamePlan.sources.m0b.caveatCount, 1);

  const falseFlowOkBase = makeFixtureInput();
  const falseFlowOkPlan = planGameOptInConfig({
    ...falseFlowOkBase,
    m0bReports: [{ ...falseFlowOkBase.m0bReports[0], samplingScope: { flowOk: false, caveats: [] } }],
  });
  assert.equal(falseFlowOkPlan.report.gamePlan.sources.m0b.allFlowOk, false);
});

test('G9. game-plan-core.mjs 浏览器安全：纯 LF、0 个 node: 导入、无 eval/new Function/TextEncoder/Date.now/Math.random/process/window', async () => {
  const raw = fs.readFileSync(CORE_PATH, 'utf8');
  assert.equal(raw.includes('\r'), false, 'game-plan-core.mjs 必须为纯 LF 行尾');
  assert.equal(/(?:from|import)\s*['"]node:/.test(raw), false, '不得 import node: 内置模块');
  assert.equal(/(?:from|import)\s*['"](?:fs|path|os|child_process|crypto|url|http|https)(?:['"/])/.test(raw), false, '不得裸导入 Node 内置模块');
  assert.equal(/\brequire\s*\(/.test(raw), false, '不得使用 require');
  assert.equal(/\bprocess\s*\./.test(raw), false, '核心纯函数不得引用 process');
  assert.equal(/TextEncoder|TextDecoder/.test(raw), false, '不得依赖 TextEncoder/TextDecoder');
  assert.equal(/(?:^|[^\w$])eval\s*\(/m.test(raw), false, '不得使用 eval(');
  assert.equal(/new\s+Function\b/.test(raw), false, '不得使用 new Function');
  assert.equal(/Date\.now|new\s+Date\b|Math\.random/.test(raw), false, '不得使用非确定性时钟/随机源');
  assert.equal(/(?:^|[^\w$])window(?:[^\w$]|$)/m.test(raw), false, '不得引用全局 window');

  const mod = await import(pathToFileURL(CORE_PATH).href);
  assert.equal(typeof mod.planGameOptInConfig, 'function');
  assert.equal(mod.GAME_PLAN_VERSION, GAME_PLAN_VERSION);
  assert.equal(mod.GAME_PLAN_STATIC_ONLY_STATEMENT, GAME_PLAN_STATIC_ONLY_STATEMENT);
});

test('G10. P2-1 回归：缺 variantKey 且无字符串 templateId 的合法描述符按 deriveRuntimeTemplateId 归一化映射，不误判组件缺失', () => {
  const variantlessTemplate = {
    templateSourceId: 'src/main.ts:1:1',
    gameId: 'clash-royale',
    defaultBytes: { f32: [0, 0], u32: [0, 0], u16: [1], u8: [] },
    slots: [
      { name: 'Hp', type: 'progress', targetType: 'f32', byteOffset: 0, slotFlags: 0, min: 0, max: 1 },
    ],
  };
  const input = {
    gameId: 'clash-royale',
    m0aReport: {
      schemaVersion: 1,
      games: [{
        id: 'clash-royale',
        topTemplates: [{ templateSourceId: 'src/main.ts:1:1', estimatedNodes: 10, estimatedInstances: 2, slotTotal: 1 }],
        childTemplates: [],
      }],
    },
    m0bReports: [{
      schemaVersion: 1,
      game: 'clash-royale',
      samplingScope: { flowOk: true, caveats: [] },
      attribution: {
        templateGroups: [{
          componentShapeKey: 'cs_variantless',
          templateSourceIds: ['src/main.ts:1:1'],
          runtimeNodes: 6,
          runtimeInstances: 3,
          runtimeInstancesByTier: { exactComponent: 2, componentExtension: 1 },
        }],
      },
    }],
    templates: [variantlessTemplate],
  };

  const plan = planGameOptInConfig(input);
  assert.doesNotThrow(() => validateOptInConfig(plan.config));
  const keys = Object.keys(plan.config.components);
  assert.equal(keys.length, 1, 'variantless 描述符应正常映射为 1 个组件而非报组件缺失');
  assert.equal(plan.config.components[keys[0]].templateId, 'air1:src/main.ts:1:1#variantless-i0');
  assert.deepEqual(plan.config.components[keys[0]].slots.map((s) => s.name), ['Hp']);
  assert.equal(plan.report.summary.mappedSlotCount, 1);
  assert.equal(plan.report.gamePlan.selection.templateMapping, 'template-descriptors');
});
