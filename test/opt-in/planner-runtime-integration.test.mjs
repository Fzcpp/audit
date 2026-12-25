import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { validateOptInConfig } from '../../src/opt-in/config.mjs';
import { openTemplateDescriptors } from '../../src/ir-loader/load-template.mjs';
import { planGameOptInConfig } from '../../tools/opt-in-planner/game-plan-core.mjs';
import { planOptInConfig } from '../../tools/opt-in-planner/planner-core.mjs';
import { AUDIT_ROOT } from '../../tools/opt-in-planner/run-opt-in-planner.mjs';
import {
  RUNTIME_INTEGRATION_VERSION,
  RUNTIME_INTEGRATION_EVIDENCE_SCOPE,
  buildSlotWriteForSpec,
  createPlanRuntimeSession,
  runPlanSlotWrites,
  applyPlanConfigToggle,
  summarizePlanSession,
} from '../../tools/opt-in-planner/runtime-integration.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const HARNESS_PATH = path.resolve(TEST_DIR, '..', '..', 'tools', 'opt-in-planner', 'runtime-integration.mjs');
const M0A_PATH = path.join(AUDIT_ROOT, 'reports', 'm0a', 'm0a-results.json');
const MANIFEST_PATH = path.join(AUDIT_ROOT, 'reports', 'compiled-ir', 'manifest.json');
const REAL_GAMES = ['clash-royale', 'boxhead'];

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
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
  const descriptors = openTemplateDescriptors(fs.readFileSync(binPath));
  return {
    gameId,
    m0aReport,
    m0bReports,
    manifest,
    templateDescriptors: { [gameId]: descriptors },
    descriptors,
  };
}

function makeSyntheticTemplate() {
  return {
    templateSourceId: 'src/hud.ts:10:5',
    variantKey: 'default',
    gameId: 'clash-royale',
    defaultBytes: { f32: [0, 0, 0, 0], u32: [0, 0], u16: [1], u8: [] },
    slots: [
      { name: 'title', type: 'text', targetType: 'f32', byteOffset: 0, slotFlags: 1, intrinsicWidthIsolation: true },
      { name: 'hpBar', type: 'progress', targetType: 'f32', byteOffset: 4, slotFlags: 0, min: 0, max: 1 },
      { name: 'visible', type: 'visibility', targetType: 'u16', byteOffset: 0, slotFlags: 0 },
    ],
  };
}

function syntheticIrPlan() {
  return planOptInConfig({
    gameId: 'clash-royale',
    templates: [makeSyntheticTemplate()],
    candidates: [{
      componentKey: 'hudCard',
      gameId: 'clash-royale',
      templateId: 'air1:src/hud.ts:10:5#default',
      slots: ['title', 'hpBar', 'visible'],
      mode: 'auto',
      fixedOuterFrame: true,
    }],
  });
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

test('I1. 真实 M213 游戏级计划喂给 src/opt-in manager：clash-royale/boxhead 全组件 engaged 且逐槽写入落 L2（计划 l1Allowed=false 保守降级）', (t) => {
  if (!hasRealFixtures()) {
    t.skip('本环境缺少 reports/m0a、reports/m0b 或 reports/compiled-ir 只读夹具');
    return;
  }
  for (const gameId of REAL_GAMES) {
    const inputs = loadRealGameInputs(gameId);
    const plan = planGameOptInConfig(inputs);
    assert.deepEqual(validateOptInConfig(plan.config), plan.config, `${gameId}: 计划 config 须通过权威 validateOptInConfig 且规范化后不变`);

    const runOnce = () => {
      const session = createPlanRuntimeSession(plan, { templateDescriptors: inputs.descriptors });
      assert.equal(session.gameId, gameId);
      assert.equal(session.config.enabled, true);
      assert.deepEqual(session.missingTemplateIds, [], `${gameId}: 每个计划组件的 templateId 都应能命中 AIR1 bridge 适配模板`);
      assert.equal(session.adaptErrors.length, 0, `${gameId}: 真实描述符适配不应失败: ${JSON.stringify(session.adaptErrors)}`);

      const plannedEntries = Object.entries(plan.config.components);
      assert.equal(session.registrations.length, plannedEntries.length);
      for (const [componentKey, entry] of plannedEntries) {
        const reg = session.registrations.find((r) => r.componentKey === componentKey);
        assert.ok(reg, `${gameId}/${componentKey} 应已注册`);
        assert.equal(reg.templateId, entry.templateId);
        assert.equal(reg.plannedMode, entry.mode);
        assert.equal(reg.engaged, entry.mode !== 'off', `${gameId}/${componentKey} 注册 engaged 须与计划 mode 一致`);
        assert.equal(reg.mode, entry.mode);
        assert.equal(reg.hasTemplate, true);
        const state = session.getState(componentKey);
        assert.equal(state.status, 'engaged');
        assert.equal(state.engaged, true);
        assert.equal(session.manager.isEngaged(componentKey), true);
      }

      const writes = [];
      for (const [componentKey, entry] of plannedEntries) {
        for (const spec of entry.slots) writes.push({ componentKey, spec });
      }
      assert.equal(writes.length, plan.report.summary.mappedSlotCount);
      assert.ok(writes.length > 0);

      const outcomes = runPlanSlotWrites(session, writes);
      assert.equal(outcomes.length, writes.length);
      for (const outcome of outcomes) {
        assert.equal(outcome.tier, 2, `${gameId}/${outcome.componentKey}/${outcome.slotName} 在 l1Allowed=false 计划下须走 L2，实际 tier=${outcome.tier} reason=${outcome.reason}`);
        assert.equal(outcome.reason, 'l1-disallowed-by-config');
        assert.equal(outcome.result.engaged, true);
      }

      const summary = summarizePlanSession(session);
      assert.equal(summary.version, RUNTIME_INTEGRATION_VERSION);
      assert.equal(summary.gameId, gameId);
      assert.equal(summary.plannedComponentCount, plannedEntries.length);
      assert.equal(summary.engagedComponentKeys.length, plannedEntries.length);
      assert.equal(summary.bypassedComponentKeys.length, 0);
      assert.equal(summary.stats.l1Writes, 0);
      assert.equal(summary.stats.l2Writes, writes.length);
      assert.equal(summary.stats.l3FallbackEvents, 0);
      assert.equal(summary.stats.nativeWrites, 0);
      assert.equal(summary.stats.kernelSteps, 0);
      assert.equal(summary.stats.measureTextCalls, 0);
      assert.equal(session.irUpdates.length, writes.length, '每条 L2 槽位写入都应经 adapter.onIrSlotUpdate 通知视图层');
      assert.equal(session.nativeWrites.length, 0);

      for (const comp of summary.components) {
        const entry = plan.config.components[comp.componentKey];
        for (const spec of entry.slots) {
          const expected = spec.type === 'text' ? 'Hello256' : spec.type === 'progress' ? 0.5 : spec.type === 'visibility' ? false : 1;
          assert.equal(comp.slotValues[spec.name], expected, `${gameId}/${comp.componentKey}/${spec.name} 写入后 mirror 值须等于写入值`);
        }
      }

      const imageUnmapped = plan.report.unmappedSlots.filter((u) => u.reasonCode === 'engine-unsupported-image-slot');
      for (const entry of Object.values(plan.config.components)) {
        assert.ok(entry.slots.every((s) => s.type !== 'image'), '计划与运行时均不得出现 image 槽（M154 ENGINE_SLOT_TYPES 拒收）');
      }
      if (gameId === 'clash-royale') {
        assert.ok(imageUnmapped.length >= 1, 'clash-royale 的 image 槽须如实留在 planner 的 unmappedSlots 而非进入运行时');
      }
      assert.throws(
        () => buildSlotWriteForSpec({ name: 'AttrSlot_src_0', type: 'image', domKind: 'attr', attrName: 'src' }),
        /unsupported slot type|image/,
      );

      return summary;
    };

    const first = runOnce();
    const second = runOnce();
    assert.equal(JSON.stringify(second), JSON.stringify(first), `${gameId}: 同一计划两次纯 Node 运行的端到端摘要须字节级一致`);
    t.diagnostic(`${gameId}: components=${first.plannedComponentCount} slotWrites=${first.stats.l2Writes} l1=0 l2=${first.stats.l2Writes} l3=${first.stats.l3FallbackEvents}`);
  }
});

test('I1b. 真实 reconcile 计划下 innerHTML 无槽位提交路径时落 L3 原生回退（tier=3 + nativeFallback，如实计数）', (t) => {
  if (!hasRealFixtures()) {
    t.skip('本环境缺少 reports/m0a、reports/m0b 或 reports/compiled-ir 只读夹具');
    return;
  }
  const inputs = loadRealGameInputs('clash-royale');
  const plan = planGameOptInConfig(inputs);
  const session = createPlanRuntimeSession(plan, { templateDescriptors: inputs.descriptors });
  const key = 'comp_clash_royale_src_main_ts_363_10';
  assert.ok(plan.config.components[key], 'clash-royale 计划应含 363 组件');

  const before = session.getStats();
  const out = session.manager.applyDomWrite(key, { kind: 'innerHTML', html: '<div>x</div>' });
  assert.equal(out.tier, 3);
  assert.equal(out.nativeFallback, true);
  assert.equal(session.nativeWrites.length, before.nativeWrites + 1);
  const after = session.getStats();
  assert.equal(after.reconcileStats.attempted, before.reconcileStats.attempted + 1);
  assert.equal(after.reconcileStats.nativeFallback, before.reconcileStats.nativeFallback + 1);
  assert.equal(after.reconcileStats.l3Rejected, before.reconcileStats.l3Rejected + 1);
  assert.equal(after.reconcileStats.patchSlotsApplied, before.reconcileStats.patchSlotsApplied, '未确认提交不得冒充 patch-slots 成功');
  assert.equal(session.getState(key).status, 'engaged', 'L3 回退后组件仍保持 engaged 策略，不伪造卸下');
});

test('I2. 合成 ir+l1Allowed 计划的 L1/L2 分流：同宽文本/progress/visibility 走 L1，变宽文本诚实降级 L2', () => {
  const plan = syntheticIrPlan();
  const entry = plan.config.components.hudCard;
  assert.equal(entry.mode, 'ir');
  assert.equal(entry.l1Allowed, true);

  const session = createPlanRuntimeSession(plan, {
    templateDescriptors: [makeSyntheticTemplate()],
    initialSlotValuesByComponent: { hudCard: { title: 'Knight' } },
  });
  assert.deepEqual(session.missingTemplateIds, []);
  assert.equal(session.registrations[0].engaged, true);
  assert.equal(session.registrations[0].mode, 'ir');

  const sameWidth = session.writeSlot('hudCard', entry.slots.find((s) => s.name === 'title'), { text: 'Archer' });
  assert.equal(sameWidth.tier, 1, `同宽文本须走 L1: ${JSON.stringify(sameWidth)}`);
  assert.equal(sameWidth.slotName, 'title');

  const wider = session.writeSlot('hudCard', entry.slots.find((s) => s.name === 'title'), { text: 'Knightly' });
  assert.equal(wider.tier, 2, `变宽文本须降级 L2: ${JSON.stringify(wider)}`);
  assert.equal(wider.reason, 'width-changed');

  const progress = session.writeSlot('hudCard', entry.slots.find((s) => s.name === 'hpBar'), { value: 0.5 });
  assert.equal(progress.tier, 1);
  const visibility = session.writeSlot('hudCard', entry.slots.find((s) => s.name === 'visible'), { visible: false });
  assert.equal(visibility.tier, 1);

  const summary = summarizePlanSession(session);
  assert.equal(summary.stats.l1Writes, 3);
  assert.equal(summary.stats.l2Writes, 1);
  assert.equal(summary.stats.l3FallbackEvents, 0);
  assert.deepEqual(summary.components[0].slotValues, { title: 'Knightly', hpBar: 0.5, visible: false });
});

test('I3. 降级/回退闭环：未知槽写落 L3 原生、6 次坏写触发熔断、合法写在熔断期跳过 IR、显式 resetCircuit 后恢复', () => {
  const plan = syntheticIrPlan();
  let now = 1000;
  const session = createPlanRuntimeSession(plan, {
    templateDescriptors: [makeSyntheticTemplate()],
    clock: () => now,
    initialSlotValuesByComponent: { hudCard: { title: 'Knight' } },
  });
  assert.equal(session.writeSlot('hudCard', { name: 'hpBar', type: 'progress' }, { value: 0.25 }).tier, 1);

  const nativeBefore = session.nativeWrites.length;
  for (let i = 0; i < 5; i += 1) {
    const bad = session.manager.applyDomWrite('hudCard', { kind: 'text', slotName: 'Nope', text: 'x' });
    assert.equal(bad.tier, 3, `第 ${i + 1} 条未知槽写须落 L3 原生`);
    assert.equal(bad.routedTo, 'native');
    assert.equal(bad.pinnedL3, false);
  }
  const sixth = session.manager.applyDomWrite('hudCard', { kind: 'text', slotName: 'Nope', text: 'x' });
  assert.equal(sixth.tier, 3);
  assert.equal(session.getState('hudCard').pinnedL3, true, '1s 窗内第 6 次 L3 事件须触发熔断（>5）');
  assert.equal(session.manager.isPinned('hudCard'), true);
  assert.equal(session.nativeWrites.length, nativeBefore + 6);

  const l1Before = session.getStats().l1Writes;
  const whilePinned = session.writeSlot('hudCard', { name: 'hpBar', type: 'progress' }, { value: 0.75 });
  assert.equal(whilePinned.tier, 3);
  assert.equal(whilePinned.reason, 'circuit-open');
  assert.equal(whilePinned.skippedIr, true);
  assert.equal(session.getStats().l1Writes, l1Before, '熔断期合法写不得走 IR');

  const reset = session.resetCircuit('hudCard');
  assert.equal(reset.found, true);
  assert.equal(reset.pinnedL3, false);
  assert.equal(session.writeSlot('hudCard', { name: 'hpBar', type: 'progress' }, { value: 0.75 }).tier, 1, 'resetCircuit 后合法写须恢复 L1');

  now += 2000;
  assert.equal(session.getState('hudCard').pinnedL3, false);
});

test('I4. 启用/禁用切换端到端：master off 后全组件 bypassed-native 且写入落原生、恢复配置后重新 engaged；跨游戏与缺描述符注册诚实 bypass', () => {
  const plan = syntheticIrPlan();
  const session = createPlanRuntimeSession(plan, {
    templateDescriptors: [makeSyntheticTemplate()],
    initialSlotValuesByComponent: { hudCard: { title: 'Knight' } },
  });
  assert.equal(session.getStats().engagedCount, 1);

  const nativeBeforeOff = session.nativeWrites.length;
  const off = applyPlanConfigToggle(session, { ...cloneJson(plan.config), enabled: false });
  assert.equal(off.engagedCount, 0);
  assert.equal(off.bypassedCount, 1);
  assert.equal(off.results[0].engaged, false);
  assert.equal(off.results[0].mode, 'off');
  assert.equal(session.getState('hudCard').status, 'bypassed-native');
  assert.equal(session.manager.isEngaged('hudCard'), false);

  const whileOff = session.manager.applyDomWrite('hudCard', { kind: 'text', slotName: 'title', text: 'Archer' });
  assert.equal(whileOff.tier, 3);
  assert.equal(whileOff.reason, 'bypassed-native');
  assert.equal(session.nativeWrites.length, nativeBeforeOff + 1);

  const on = applyPlanConfigToggle(session, cloneJson(plan.config));
  assert.equal(on.engagedCount, 1);
  assert.equal(session.getState('hudCard').status, 'engaged');
  assert.equal(session.writeSlot('hudCard', { name: 'hpBar', type: 'progress' }, { value: 0.5 }).tier, 1);

  const crossGame = createPlanRuntimeSession({ config: { gameId: 'clash-royale' } }, { templateDescriptors: [makeSyntheticTemplate()] });
  assert.equal(crossGame.gameId, 'clash-royale');
  const crossReg = crossGame.manager.registerComponent({
    gameId: 'boxhead',
    componentKey: 'hudCard',
    host: { id: 'cross-host' },
    config: cloneJson(plan.config),
    templateDescriptor: crossGame.templateById.get(plan.config.components.hudCard.templateId),
  });
  assert.equal(crossReg.engaged, false, '计划锁定 clash-royale 后以 boxhead 注册该组件须诚实 bypass，不得串游戏 engaged');
  assert.equal(crossGame.getState('hudCard').status, 'bypassed-native');
  assert.equal(crossGame.getState('hudCard').mode, 'off');

  const missing = createPlanRuntimeSession(plan, {
    templateDescriptors: [makeSyntheticTemplate()],
    registerWithoutTemplateFor: ['hudCard'],
  });
  assert.equal(missing.registrations[0].hasTemplate, false);
  assert.equal(missing.registrations[0].engaged, false);
  assert.equal(missing.getState('hudCard').status, 'bypassed-native');
  const missingWrite = missing.manager.applyDomWrite('hudCard', { kind: 'text', slotName: 'title', text: 'Archer' });
  assert.equal(missingWrite.tier, 3);
  assert.equal(missingWrite.reason, 'bypassed-native');
});

test('I5. 非法计划诚实拒绝：坏版本/未知游戏/image 槽/未知根键/非对象计划在建 session 与 setConfig 时均抛错且不污染现有会话', () => {
  const plan = syntheticIrPlan();
  const baseConfig = cloneJson(plan.config);
  const descriptors = [makeSyntheticTemplate()];

  assert.throws(() => createPlanRuntimeSession(null, { templateDescriptors: descriptors }), /plan/);
  assert.throws(() => createPlanRuntimeSession([], { templateDescriptors: descriptors }), /plan/);
  assert.throws(() => createPlanRuntimeSession({}, { templateDescriptors: descriptors }), /config|plan/);
  assert.throws(
    () => createPlanRuntimeSession({ config: { ...baseConfig, version: 2 } }, { templateDescriptors: descriptors }),
    /version must be 1/,
  );
  assert.throws(
    () => createPlanRuntimeSession({ config: { ...baseConfig, enabledGames: ['nope-game'] } }, { templateDescriptors: descriptors }),
    /unknown game id/,
  );
  assert.throws(
    () => createPlanRuntimeSession({
      config: {
        ...baseConfig,
        components: { bad: { templateId: 't', mode: 'ir', slots: [{ name: 'x', type: 'image', domKind: 'attr', attrName: 'src' }] } },
      },
    }, { templateDescriptors: descriptors }),
    /text\|progress\|state\|visibility|image/,
  );
  assert.throws(
    () => createPlanRuntimeSession({ config: { ...baseConfig, bogusKey: 1 } }, { templateDescriptors: descriptors }),
    /unknown root key/,
  );
  assert.throws(
    () => createPlanRuntimeSession({ config: null }, { templateDescriptors: descriptors }),
    /plain object|config/,
  );

  const session = createPlanRuntimeSession(plan, { templateDescriptors: descriptors });
  assert.equal(session.getState('hudCard').status, 'engaged');
  assert.throws(() => applyPlanConfigToggle(session, { ...baseConfig, version: 2 }), /version must be 1/);
  assert.equal(session.config.version, 1, '非法 setConfig 不得覆盖现有合法配置');
  assert.equal(session.getState('hudCard').status, 'engaged', '非法 setConfig 不得卸下现有组件');
  assert.equal(session.manager.isEngaged('hudCard'), true);

  assert.throws(() => buildSlotWriteForSpec({ name: 'x', type: 'banana' }), /unsupported slot type/);
  assert.deepEqual(buildSlotWriteForSpec({ name: 't', type: 'text' }), { kind: 'text', slotName: 't', text: 'Hello256' });
  assert.deepEqual(buildSlotWriteForSpec({ name: 'p', type: 'progress' }), { kind: 'progress', slotName: 'p', value: 0.5 });
  assert.deepEqual(buildSlotWriteForSpec({ name: 'v', type: 'visibility' }), { kind: 'visibility', slotName: 'v', visible: false });
  assert.deepEqual(
    buildSlotWriteForSpec({ name: 's', type: 'state', stateMap: { idle: 0, active: 3 } }, { state: 'active' }),
    { kind: 'state', slotName: 's', value: 3 },
  );
});

test('I6. runtime-integration.mjs 浏览器安全与诚实口径：纯 LF、0 个 node: 导入、无 eval/new Function/Date.now/Math.random/process，且证据范围明示非 Chrome 硬门', async () => {
  const raw = fs.readFileSync(HARNESS_PATH, 'utf8');
  assert.equal(raw.includes('\r'), false, 'runtime-integration.mjs 必须为纯 LF 行尾');
  assert.equal(/(?:from|import)\s*['"]node:/.test(raw), false, '不得 import node: 内置模块');
  assert.equal(/(?:from|import)\s*['"](?:fs|path|os|child_process|crypto|url|http|https)(?:['"/])/.test(raw), false, '不得裸导入 Node 内置模块');
  assert.equal(/\brequire\s*\(/.test(raw), false, '不得使用 require');
  assert.equal(/\bprocess\s*\./.test(raw), false, '核心 harness 不得引用 process');
  assert.equal(/TextEncoder|TextDecoder/.test(raw), false, '不得依赖 TextEncoder/TextDecoder');
  assert.equal(/(?:^|[^\w$])eval\s*\(/m.test(raw), false, '不得使用 eval(');
  assert.equal(/new\s+Function\b/.test(raw), false, '不得使用 new Function');
  assert.equal(/Date\.now|new\s+Date\b|Math\.random/.test(raw), false, '不得使用非确定性时钟/随机源');
  assert.equal(/(?:^|[^\w$])window(?:[^\w$]|$)/m.test(raw), false, '不得引用全局 window');

  const mod = await import(pathToFileURL(HARNESS_PATH).href);
  assert.equal(mod.RUNTIME_INTEGRATION_VERSION, RUNTIME_INTEGRATION_VERSION);
  assert.equal(typeof mod.createPlanRuntimeSession, 'function');
  assert.equal(RUNTIME_INTEGRATION_EVIDENCE_SCOPE.pureNodeOnly, true);
  assert.equal(RUNTIME_INTEGRATION_EVIDENCE_SCOPE.realGameChromeDualRun, false);
  assert.equal(RUNTIME_INTEGRATION_EVIDENCE_SCOPE.browserVerified, false);
  assert.equal(RUNTIME_INTEGRATION_EVIDENCE_SCOPE.hardGateEvaluated, false);
  assert.equal(RUNTIME_INTEGRATION_EVIDENCE_SCOPE.hardGateClaim, 'none');
  assert.match(RUNTIME_INTEGRATION_EVIDENCE_SCOPE.statement, /未/);
  assert.match(RUNTIME_INTEGRATION_EVIDENCE_SCOPE.statement, /不代表/);
  const serialized = JSON.stringify(RUNTIME_INTEGRATION_EVIDENCE_SCOPE);
  for (const forbidden of ['dualRunPassed', 'hardGatePassed', 'p0Passed']) {
    assert.equal(serialized.includes(forbidden), false, `证据范围不得出现伪造门结论字段 ${forbidden}`);
  }
});
