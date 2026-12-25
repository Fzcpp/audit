import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  KNOWN_GAME_IDS,
  OPT_IN_SCHEMA_VERSION,
  resolveComponentOptIn,
  validateOptInConfig,
} from '../../src/opt-in/config.mjs';
import { openTemplateDescriptors } from '../../src/ir-loader/load-template.mjs';
import { adaptAir1TemplateForRuntime } from '../../src/runtime/air1-runtime-bridge.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createOptInManager } from '../../src/opt-in/manager.mjs';
import {
  PLANNER_VERSION,
  planOptInConfig,
} from '../../tools/opt-in-planner/planner-core.mjs';
import {
  AUDIT_ROOT,
  runCli,
  validateOutputFilePath,
} from '../../tools/opt-in-planner/run-opt-in-planner.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CORE_PATH = path.resolve(TEST_DIR, '..', '..', 'tools', 'opt-in-planner', 'planner-core.mjs');
const CLI_PATH = path.resolve(TEST_DIR, '..', '..', 'tools', 'opt-in-planner', 'run-opt-in-planner.mjs');
const MANIFEST_PATH = path.join(AUDIT_ROOT, 'reports', 'compiled-ir', 'manifest.json');
const M0A_PATH = path.join(AUDIT_ROOT, 'reports', 'm0a', 'm0a-results.json');
const LK2_MANIFEST_PATH = path.join(AUDIT_ROOT, 'reports', 'lk2-prebake', 'manifest.json');

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
}

function loadRealCompiledIr(gameIds) {
  const manifest = readJsonIfExists(MANIFEST_PATH);
  const m0aReport = readJsonIfExists(M0A_PATH);
  if (!manifest || !Array.isArray(manifest.games)) return null;
  const templateDescriptors = {};
  for (const gid of gameIds) {
    const game = manifest.games.find((g) => g.gameId === gid);
    if (!game || typeof game.file !== 'string') return null;
    const binPath = path.resolve(path.dirname(MANIFEST_PATH), game.file);
    if (!fs.existsSync(binPath)) return null;
    templateDescriptors[gid] = openTemplateDescriptors(fs.readFileSync(binPath));
  }
  return { manifest, m0aReport, templateDescriptors };
}

const FIXTURE_TEMPLATES = [
  {
    templateId: 'fixture.isolated-card',
    componentShapeKey: 'shape:isolated-card',
    flags: 0,
    defaultBytes: { f32: new Array(8).fill(0), u32: new Array(8).fill(0), u16: new Array(4).fill(1), u8: [] },
    slots: [
      { name: 'title', type: 'text', targetType: 'f32', byteOffset: 0, slotFlags: 0x01, intrinsicWidthIsolation: true, min: 0 },
      { name: 'hpBar', type: 'progress', targetType: 'f32', byteOffset: 4, slotFlags: 0, min: 0, max: 1 },
      { name: 'visible', type: 'visibility', targetType: 'u16', byteOffset: 0, slotFlags: 0, min: 0, max: 1 },
      { name: 'cardState', type: 'state', targetType: 'u32', byteOffset: 0, slotFlags: 0, stateMap: { idle: 0, active: 1 } },
      { name: 'icon', type: 'image', targetType: 'u32', byteOffset: 4, slotFlags: 0, attrName: 'src' },
      { name: '', type: 'text', targetType: 'f32', byteOffset: 8, slotFlags: 0 },
    ],
  },
  {
    templateId: 'fixture.non-isolated-text',
    componentShapeKey: 'shape:non-isolated-text',
    defaultBytes: { f32: new Array(8).fill(0), u32: new Array(8).fill(0), u16: new Array(4).fill(1), u8: [] },
    slots: [
      { name: 'label', type: 'text', targetType: 'f32', byteOffset: 0, slotFlags: 0 },
      { name: 'value', type: 'text', targetType: 'u32', byteOffset: 0, slotFlags: 0 },
    ],
  },
  {
    templateId: 'fixture.dynamic-class-frag',
    defaultBytes: { f32: new Array(8).fill(0), u32: new Array(8).fill(0), u16: new Array(4).fill(1), u8: [] },
    m0aSlotCounts: { TextSlot: 1, ClassSlot: 2, StyleSlot: 1, FragmentSlot: 1, AttrSlot: 1 },
    slots: [
      { name: 'txt', type: 'text', targetType: 'f32', byteOffset: 0, slotFlags: 1, intrinsicWidthIsolation: true },
      { name: 'dynClass', kind: 'class', byteOffset: 4 },
    ],
  },
];

function fixtureInput(candidates, extra = {}) {
  return {
    gameId: 'clash-royale',
    templates: FIXTURE_TEMPLATES,
    candidates,
    ...extra,
  };
}

test('01. 真实 reports/compiled-ir + m0a 生成 clash-royale / boxhead 配置并 100% 通过权威 validateOptInConfig', (t) => {
  const real = loadRealCompiledIr(['clash-royale', 'boxhead', 'brick-breaker']);
  if (!real) {
    const fallback = fixtureInput([
      { componentKey: 'hpBar', templateId: 'fixture.isolated-card', slots: ['hpBar', 'visible'] },
      { componentKey: 'label', templateId: 'fixture.non-isolated-text', slots: ['label'] },
    ], { gameId: 'clash-royale' });
    const planned = planOptInConfig(fallback);
    assert.deepEqual(validateOptInConfig(planned.config), planned.config);
    return;
  }

  for (const gameId of ['clash-royale', 'boxhead', 'brick-breaker']) {
    const builtin = planOptInConfig(
      { ...real, gameId, builtinExample: gameId },
      { builtinExample: gameId },
    );
    assert.equal(builtin.config.gameId, gameId);
    assert.equal(builtin.config.enabled, true);
    assert.ok(builtin.config.enabledGames.includes(gameId));
    const validated = validateOptInConfig(builtin.config);
    assert.equal(validated.version, OPT_IN_SCHEMA_VERSION);
    assert.equal(builtin.report.validation.validateOptInConfigPassed, true);
    assert.ok(builtin.report.summary.plannedComponentCount >= 2, `${gameId} 至少规划出 2 个组件`);
    assert.ok(builtin.report.summary.mappedSlotCount > 0, `${gameId} 映射到真实槽位`);
    assert.ok(builtin.report.summary.unmappedSlotCount >= 0);

    for (const [componentKey, entry] of Object.entries(builtin.config.components)) {
      assert.equal(typeof entry.templateId, 'string');
      assert.ok(entry.templateId.startsWith('air1:'), `templateId 应为派生的运行时字符串 ID: ${entry.templateId}`);
      assert.ok(!entry.templateId.includes('\\') && !/^[A-Za-z]:/.test(entry.templateId), 'templateId 不泄漏绝对路径');
      const resolved = resolveComponentOptIn(validated, gameId, componentKey);
      assert.equal(resolved.engaged, entry.mode !== 'off');
      assert.equal(resolved.mode, entry.mode);
    }

    const namedCandidates = real.templateDescriptors[gameId].slice(0, 3).map((desc, index) => ({
      componentKey: `${gameId.replace(/-/g, '_')}Widget${index}`,
      gameId,
      templateId: `air1:${desc.templateSourceId}#${desc.variantKey}`,
      slots: desc.slots.slice(0, 3).map((s) => s.name),
      mode: 'auto',
    }));
    const custom = planOptInConfig({ ...real, gameId, candidates: namedCandidates }, { gameId });
    assert.doesNotThrow(() => validateOptInConfig(custom.config));
    assert.ok(custom.report.summary.mappedSlotCount > 0);

    const jsonOnly = planOptInConfig(
      { manifest: real.manifest, m0aReport: real.m0aReport, gameId, builtinExample: gameId },
      { builtinExample: gameId },
    );
    assert.doesNotThrow(() => validateOptInConfig(jsonOnly.config));
    assert.equal(JSON.stringify(jsonOnly.config), JSON.stringify(builtin.config), `${gameId}: 仅 manifest+m0a JSON 与解码 .air1 二进制的规划结果一致`);
  }
});

test('01b. CLI --builtin-example 与 --lk2-manifest / --manifest / --m0a-report 组合均产出权威合法配置', () => {
  for (const gameId of ['clash-royale', 'boxhead']) {
    const cliResult = runCli(['--builtin-example', gameId], {
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(cliResult.exitCode, 0);
    assert.doesNotThrow(() => validateOptInConfig(cliResult.result.config));
    assert.equal(cliResult.result.config.gameId, gameId);
  }

  const lk2 = readJsonIfExists(LK2_MANIFEST_PATH);
  if (lk2 && fs.existsSync(path.resolve(AUDIT_ROOT, 'reports', 'lk2-prebake', lk2.binaries[0].file))) {
    const m0aArg = fs.existsSync(M0A_PATH) ? ['--m0a-report', M0A_PATH] : [];
    const res = runCli([
      '--lk2-manifest', LK2_MANIFEST_PATH,
      ...m0aArg,
      '--builtin-example', 'clash-royale',
    ], { stdout: () => {}, stderr: () => {} });
    assert.equal(res.exitCode, 0);
    assert.doesNotThrow(() => validateOptInConfig(res.result.config));
  }
});

test('02. 对照 30+ 组合法/非法 slot 输入：输出 100% 过 validateOptInConfig 且 unmappedSlots 如实报告', async (t) => {
  const cases = [
    { label: '合法文本槽（bit0=1 + 固定外框）', slots: ['title'], candidate: { fixedOuterFrame: true }, expectNames: ['title'], expectUnmapped: [] },
    { label: '合法 progress 槽', slots: ['hpBar'], expectNames: ['hpBar'], expectUnmapped: [] },
    { label: '合法 visibility 槽', slots: ['visible'], expectNames: ['visible'], expectUnmapped: [] },
    { label: '合法 state 槽 + stateMap', slots: [{ name: 'cardState', stateMap: { idle: 0, active: 1 } }], expectNames: ['cardState'], expectUnmapped: [] },
    { label: 'image 槽按 M154 ENGINE_SLOT_TYPES 不进入 config.slots（记入 unmappedSlots 保留 L3 降级）', slots: [{ name: 'icon', domKind: 'attr', attrName: 'src' }], expectNames: [], expectUnmapped: ['icon'], expectReasonCodes: { icon: 'engine-unsupported-image-slot' } },
    { label: 'image 槽自动槽位模式也不进入 config.slots 且记入 unmappedSlots', slots: undefined, expectNames: ['cardState', 'hpBar', 'title', 'visible'], expectUnmapped: ['icon'], expectReasonCodes: { icon: 'engine-unsupported-image-slot' } },
    { label: '不存在的槽名', slots: ['missingSlot'], expectNames: [], expectUnmapped: ['missingSlot'] },
    { label: '请求内重复槽名', slots: ['hpBar', 'hpBar'], expectNames: ['hpBar'], expectUnmapped: ['hpBar'] },
    { label: '三次重复同一槽名', slots: ['hpBar', 'hpBar', 'hpBar'], expectNames: ['hpBar'], expectUnmapped: ['hpBar'] },
    { label: '空字符串槽名', slots: [''], expectNames: [], expectUnmapped: [''] },
    { label: '纯空白槽名', slots: ['   '], expectNames: [], expectUnmapped: ['   '] },
    { label: '首尾含空格未 trim 的槽名', slots: [' hpBar '], expectNames: [], expectUnmapped: [' hpBar '] },
    { label: '非字符串槽项数字', slots: [123], expectNames: [], expectUnmapped: ['123'] },
    { label: 'null 槽项', slots: [null], expectNames: [], expectUnmapped: ['null'] },
    { label: '对象槽项缺少 name', slots: [{ type: 'text' }], expectNames: [], expectUnmapped: ['undefined'] },
    { label: '未知 type: banana', slots: [{ name: 'hpBar', type: 'banana' }], expectNames: [], expectUnmapped: ['hpBar'] },
    { label: '未知 type 且模板中不存在该 type', slots: [{ name: 'title', type: 'attr' }], expectNames: [], expectUnmapped: ['title'] },
    { label: 'domKind innerHTML 被 validateSlotSpec 拒绝', slots: [{ name: 'hpBar', domKind: 'innerHTML' }], expectNames: [], expectUnmapped: ['hpBar'] },
    { label: 'domKind scroll 被 validateSlotSpec 拒绝', slots: [{ name: 'hpBar', domKind: 'scroll' }], expectNames: [], expectUnmapped: ['hpBar'] },
    { label: 'domKind attr 缺 attrName', slots: [{ name: 'hpBar', domKind: 'attr' }], expectNames: [], expectUnmapped: ['hpBar'] },
    { label: 'domKind style 缺 prop', slots: [{ name: 'hpBar', domKind: 'style' }], expectNames: [], expectUnmapped: ['hpBar'] },
    { label: 'text 类型搭配 domKind class 不兼容', slots: [{ name: 'title', domKind: 'class' }], expectNames: [], expectUnmapped: ['title'] },
    { label: 'progress 类型搭配 domKind class 不兼容', slots: [{ name: 'hpBar', domKind: 'class' }], expectNames: [], expectUnmapped: ['hpBar'] },
    { label: '含连字符的特殊 attr 名合法映射（progress 槽 attr 写入）', slots: [{ name: 'hpBar', domKind: 'attr', attrName: 'data-card-id' }], expectNames: ['hpBar'], expectUnmapped: [] },
    { label: '含连字符的 CSS property（含厂商前缀）合法映射', slots: [{ name: 'hpBar', domKind: 'style', prop: '--hp-pct' }], expectNames: ['hpBar'], expectUnmapped: [] },
    { label: '含连字符 selector 合法映射', slots: [{ name: 'title', selector: '.card-title[data-active]' }], expectNames: ['title'], expectUnmapped: [] },
    { label: '含连字符 target 合法映射', slots: [{ name: 'hpBar', target: 'hp-bar-node' }], expectNames: ['hpBar'], expectUnmapped: [] },
    { label: '负 index 非法', slots: [{ name: 'hpBar', index: -1 }], expectNames: [], expectUnmapped: ['hpBar'] },
    { label: '非整数 index 非法', slots: [{ name: 'hpBar', index: 1.5 }], expectNames: [], expectUnmapped: ['hpBar'] },
    { label: '合法非负 index + fixedWidth + width', slots: [{ name: 'hpBar', index: 2, fixedWidth: true, width: 64 }], expectNames: ['hpBar'], expectUnmapped: [] },
    { label: 'width 为 0 违反 validateSlotSpec 正数规则', slots: [{ name: 'hpBar', width: 0 }], expectNames: [], expectUnmapped: ['hpBar'] },
    { label: 'min > max 区间倒置', slots: [{ name: 'hpBar', min: 0.8, max: 0.2 }], expectNames: [], expectUnmapped: ['hpBar'] },
    { label: 'min 为负数', slots: [{ name: 'hpBar', min: -1 }], expectNames: [], expectUnmapped: ['hpBar'] },
    { label: 'stateMap 含负数违反 u32 约束', slots: [{ name: 'cardState', stateMap: { bad: -1 } }], expectNames: [], expectUnmapped: ['cardState'] },
    { label: 'stateMap 含 NaN/对象非法值', slots: [{ name: 'cardState', stateMap: { bad: {} } }], expectNames: [], expectUnmapped: ['cardState'] },
    { label: '请求夹带未知额外字段 extraKey（已忽略并保留合法部分）', slots: [{ name: 'hpBar', extraKey: 123, note: 'x' }], expectNames: ['hpBar'], expectUnmapped: [] },
    { label: '全部请求均不可映射时 mode=ir 自动降级 reconcile（slots 为空）', slots: ['missingOnly'], mode: 'ir', expectNames: [], expectUnmapped: ['missingOnly'] },
  ];
  assert.ok(cases.length >= 20);

  for (const item of cases) {
    await t.test(item.label, () => {
      const candidate = {
        componentKey: 'testWidget',
        templateId: 'fixture.isolated-card',
        ...(item.slots !== undefined ? { slots: item.slots } : {}),
        ...(item.mode ? { mode: item.mode } : {}),
        ...(item.candidate || {}),
      };
      const { config, report } = planOptInConfig(fixtureInput([candidate]));
      assert.doesNotThrow(() => validateOptInConfig(config), item.label);
      const planned = config.components.testWidget;
      assert.deepEqual(planned.slots.map((s) => s.name), item.expectNames, `${item.label} mapped names`);
      for (const slot of planned.slots) {
        assert.ok(!Object.prototype.hasOwnProperty.call(slot, 'extraKey'));
        assert.ok(!Object.prototype.hasOwnProperty.call(slot, 'note'));
        assert.notEqual(slot.type, 'image', `${item.label}: M154 拒收 type:'image'，config.slots 不得发出`);
        if (slot.type === 'text') {
          assert.ok(slot.domKind === undefined || slot.domKind === 'text');
        }
        assert.notEqual(slot.domKind, 'innerHTML');
        assert.notEqual(slot.domKind, 'scroll');
      }

      for (const expectedMissing of item.expectUnmapped) {
        assert.ok(
          report.unmappedSlots.some((u) => u.componentKey === 'testWidget' && String(u.slotName) === String(expectedMissing)),
          `${item.label}: unmappedSlots 应包含 '${expectedMissing}'，实际 ${JSON.stringify(report.unmappedSlots)}`,
        );
      }
      for (const [expectedSlot, expectedCode] of Object.entries(item.expectReasonCodes || {})) {
        assert.ok(
          report.unmappedSlots.some((u) => u.componentKey === 'testWidget' && String(u.slotName) === String(expectedSlot) && u.reasonCode === expectedCode),
          `${item.label}: unmappedSlots 应含 ${expectedSlot}:${expectedCode}，实际 ${JSON.stringify(report.unmappedSlots)}`,
        );
      }
      if (item.expectUnmapped.length === 0) {
        assert.equal(report.unmappedSlots.length, 0, `${item.label}: 不应有误报 unmappedSlots`);
      }
      if (planned.mode === 'ir') assert.ok(planned.slots.length > 0);
    });
  }

  await t.test('模板描述符自身携带未知 kind（数字 99 / 字符串 banana）时不进入 slots 且记入 unmappedSlots', () => {
    const customTemplate = {
      templateId: 'fixture.unknown-kinds',
      defaultBytes: { f32: new Array(8).fill(0), u32: new Array(8).fill(0), u16: [1, 1], u8: [] },
      slots: [
        { name: 'goodText', type: 'text', targetType: 'f32', byteOffset: 0, slotFlags: 1 },
        { name: 'weirdKind99', type: 99, kind: 99, byteOffset: 4, targetType: 'u32' },
        { name: 'bananaKind', kind: 'banana', byteOffset: 8, targetType: 'u32' },
        { name: 'imageNoAttr', type: 'image', byteOffset: 12, targetType: 'u32' },
      ],
    };
    const { config, report } = planOptInConfig({
      gameId: 'boxhead',
      templates: [customTemplate],
      candidates: [
        { componentKey: 'k1', templateId: 'fixture.unknown-kinds', slots: ['weirdKind99', 'bananaKind', 'imageNoAttr', 'goodText'] },
        { componentKey: 'k2', templateId: 'fixture.unknown-kinds' },
      ],
    });
    assert.doesNotThrow(() => validateOptInConfig(config));
    assert.deepEqual(config.components.k1.slots.map((s) => s.name), ['goodText']);
    assert.deepEqual(config.components.k2.slots.map((s) => s.name), ['goodText']);
    for (const name of ['weirdKind99', 'bananaKind', 'imageNoAttr']) {
      assert.ok(report.unmappedSlots.some((u) => u.slotName === name), `unmappedSlots 应含 ${name}`);
    }
  });
});

test('03. 保守降级：slotFlags bit0=0 或未证明 intrinsicWidthIsolation 的文本槽绝不无条件准入 L1', () => {
  const bit0Zero = planOptInConfig(fixtureInput([
    { componentKey: 'textOnlyAuto', templateId: 'fixture.non-isolated-text', slots: ['label', 'value'] },
    { componentKey: 'textOnlyExplicitIr', templateId: 'fixture.non-isolated-text', mode: 'ir', slots: ['label'] },
    { componentKey: 'explicitL1Request', templateId: 'fixture.non-isolated-text', mode: 'ir', l1Allowed: true, fixedOuterFrame: true, slots: ['label'] },
  ]));
  assert.doesNotThrow(() => validateOptInConfig(bit0Zero.config));

  const autoComp = bit0Zero.config.components.textOnlyAuto;
  assert.equal(autoComp.mode, 'reconcile');
  assert.equal(autoComp.l1Allowed, false);

  const irComp = bit0Zero.config.components.textOnlyExplicitIr;
  assert.equal(irComp.mode, 'ir');
  assert.equal(irComp.l1Allowed, false);
  assert.equal(irComp.slots.length, 1);

  const reqComp = bit0Zero.config.components.explicitL1Request;
  assert.equal(reqComp.l1Allowed, false);

  const bit0Report = bit0Zero.report.components.find((c) => c.componentKey === 'textOnlyAuto');
  assert.match(bit0Report.l1Reason, /intrinsicWidthIsolation|slotFlags bit0/);
  assert.equal(bit0Report.mappedSlots.every((s) => s.l1Eligible === false), true);

  const withFixedFrameFlagZero = planOptInConfig(fixtureInput([
    { componentKey: 'stillNotIsolated', templateId: 'fixture.non-isolated-text', fixedOuterFrame: true, mode: 'auto', slots: ['label'] },
  ]));
  assert.notEqual(withFixedFrameFlagZero.config.components.stillNotIsolated.l1Allowed, true);
  assert.equal(withFixedFrameFlagZero.config.components.stillNotIsolated.mode, 'reconcile');

  const trulyIsolatedFixedFrame = planOptInConfig(fixtureInput([
    { componentKey: 'goodText', templateId: 'fixture.isolated-card', fixedOuterFrame: true, mode: 'auto', slots: ['title'] },
  ]));
  assert.equal(trulyIsolatedFixedFrame.config.components.goodText.mode, 'ir');
  assert.equal(trulyIsolatedFixedFrame.config.components.goodText.l1Allowed, true);
  assert.equal(validateOptInConfig(trulyIsolatedFixedFrame.config).components.goodText.l1Allowed, true);

  const numericSlots = planOptInConfig(fixtureInput([
    { componentKey: 'numericOnly', templateId: 'fixture.isolated-card', mode: 'auto', slots: ['hpBar', 'visible'] },
  ]));
  assert.equal(numericSlots.config.components.numericOnly.mode, 'ir');
  assert.equal(numericSlots.config.components.numericOnly.l1Allowed, true);

  const dynamicClassTemplate = planOptInConfig(fixtureInput([
    { componentKey: 'dynClassComp', templateId: 'fixture.dynamic-class-frag', fixedOuterFrame: true, mode: 'auto' },
    { componentKey: 'dynClassIrForced', templateId: 'fixture.dynamic-class-frag', fixedOuterFrame: true, mode: 'ir' },
  ]));
  assert.doesNotThrow(() => validateOptInConfig(dynamicClassTemplate.config));
  assert.equal(dynamicClassTemplate.config.components.dynClassComp.mode, 'reconcile');
  assert.equal(dynamicClassTemplate.config.components.dynClassComp.l1Allowed, false);
  assert.equal(dynamicClassTemplate.config.components.dynClassIrForced.l1Allowed, false);

  const real = loadRealCompiledIr(['clash-royale']);
  if (real) {
    const realTextIr = planOptInConfig({
      ...real,
      gameId: 'clash-royale',
      candidates: real.templateDescriptors['clash-royale']
        .filter((d) => d.slots.some((s) => s.type === 'text'))
        .slice(0, 5)
        .map((d, i) => ({
          componentKey: `realText${i}`,
          templateId: `air1:${d.templateSourceId}#${d.variantKey}`,
          mode: 'auto',
        })),
    }, { gameId: 'clash-royale' });
    assert.doesNotThrow(() => validateOptInConfig(realTextIr.config));
    for (const c of Object.values(realTextIr.config.components)) {
      if (c.mode === 'ir') {
        const hasUnprovenText = c.slots.some((s) => s.type === 'text');
        assert.equal(hasUnprovenText, false, '真实合成模板文本槽 bit0=0 绝不被标成 L1 直写 ir');
      }
    }
  }
});

test('04. 确定性：连续两次 planOptInConfig 与 CLI（stdout 与 --out）字节级一致、无绝对路径/时间戳泄漏', () => {
  const inputA = fixtureInput([
    { componentKey: 'zeta', templateId: 'fixture.isolated-card', slots: ['visible', 'hpBar', 'missingZ', 'missingA'], mode: 'auto' },
    { componentKey: 'alpha', templateId: 'fixture.non-isolated-text', slots: ['value', 'label', 'nope'] },
  ]);
  const inputB = fixtureInput([
    { componentKey: 'alpha', templateId: 'fixture.non-isolated-text', slots: ['label', 'value', 'nope'] },
    { componentKey: 'zeta', templateId: 'fixture.isolated-card', slots: ['missingA', 'hpBar', 'visible', 'missingZ'], mode: 'auto' },
  ]);

  const r1 = JSON.stringify(planOptInConfig(inputA));
  const r2 = JSON.stringify(planOptInConfig(inputA));
  const r3 = JSON.stringify(planOptInConfig(inputB));
  assert.equal(r1, r2, '同一输入连续两次运行结果字节级一致');
  assert.equal(r1, r3, '槽顺序与候选顺序扰动后输出仍字节级一致（code-unit 规范排序）');
  assert.equal(r1.includes('Date'), false);
  assert.equal(/[A-Za-z]:\\\\/.test(r1), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'optin-planner-det-'));
  try {
    const candPath = path.join(tmpDir, 'candidates.json');
    const outA = path.join(tmpDir, 'out-a.json');
    const outB = path.join(tmpDir, 'out-b.json');
    fs.writeFileSync(candPath, JSON.stringify({
      gameId: 'clash-royale',
      candidates: [
        { componentKey: 'w2', templateId: 'fixture.isolated-card', slots: ['hpBar', 'nope'] },
        { componentKey: 'w1', templateId: 'fixture.non-isolated-text', slots: ['label'] },
      ],
    }), 'utf8');

    const run1 = spawnSync(process.execPath, [CLI_PATH, '--candidates', candPath, '--game', 'clash-royale', '--out', outA, '--force'], { encoding: 'utf8' });
    const run2 = spawnSync(process.execPath, [CLI_PATH, '--candidates', candPath, '--game', 'clash-royale', '--out', outB, '--force'], { encoding: 'utf8' });
    assert.equal(run1.status, 0, run1.stderr);
    assert.equal(run2.status, 0, run2.stderr);
    const bufA = fs.readFileSync(outA);
    const bufB = fs.readFileSync(outB);
    assert.ok(bufA.equals(bufB), '两次 CLI --out 文件字节级一致');
    assert.doesNotThrow(() => validateOptInConfig(JSON.parse(bufA.toString('utf8')).config));

    const stdoutRun1 = spawnSync(process.execPath, [CLI_PATH, '--candidates', candPath], { encoding: 'utf8' });
    const stdoutRun2 = spawnSync(process.execPath, [CLI_PATH, '--candidates', candPath], { encoding: 'utf8' });
    assert.equal(stdoutRun1.status, 0);
    assert.equal(stdoutRun1.stdout, stdoutRun2.stdout, '两次 CLI stdout 字节级一致');
    assert.equal(stdoutRun1.stdout, bufA.toString('utf8'), '--out 内容与 stdout 输出字节级一致');

    const builtinRun1 = spawnSync(process.execPath, [CLI_PATH, '--builtin-example', 'clash-royale'], { encoding: 'utf8' });
    const builtinRun2 = spawnSync(process.execPath, [CLI_PATH, '--builtin-example', 'clash-royale'], { encoding: 'utf8' });
    assert.equal(builtinRun1.status, 0);
    assert.equal(builtinRun1.stdout, builtinRun2.stdout);
    const builtinParsed = JSON.parse(builtinRun1.stdout);
    assert.doesNotThrow(() => validateOptInConfig(builtinParsed.config));

    assert.equal(fs.existsSync(path.join(tmpDir, 'reports')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('04b. 错误处理：重复 componentKey、未知 gameId、非法 componentKey、未知 mode 均抛清晰中文错误且 CLI 非零退出', () => {
  assert.throws(
    () => planOptInConfig(fixtureInput([
      { componentKey: 'dup', templateId: 'fixture.isolated-card' },
      { componentKey: 'dup', templateId: 'fixture.isolated-card' },
    ])),
    /重复|冲突/,
  );

  assert.throws(
    () => planOptInConfig({ gameId: 'unknown-game-xyz', candidates: [{ componentKey: 'a', templateId: 't' }] }),
    /未知 gameId|不在 KNOWN_GAME_IDS/,
  );
  assert.throws(
    () => planOptInConfig(fixtureInput([{ componentKey: 'bad', templateId: 't', gameId: 'not-a-game' }])),
    /gameId/,
  );
  assert.throws(
    () => planOptInConfig(fixtureInput([{ componentKey: 'not-valid-!', templateId: 'fixture.isolated-card' }])),
    /标识符/,
  );
  assert.throws(
    () => planOptInConfig(fixtureInput([{ componentKey: 'enabled', templateId: 'fixture.isolated-card' }])),
    /保留键/,
  );
  assert.throws(
    () => planOptInConfig(fixtureInput([{ componentKey: 'badMode', templateId: 'fixture.isolated-card', mode: 'l1' }])),
    /mode/,
  );

  const badGameCli = spawnSync(process.execPath, [CLI_PATH, '--builtin-example', 'not-a-game'], { encoding: 'utf8' });
  assert.notEqual(badGameCli.status, 0, '未知 gameId CLI 必须非零退出');
  assert.match(badGameCli.stderr, /gameId|KNOWN_GAME_IDS/);

  const badCandCli = spawnSync(process.execPath, [
    CLI_PATH,
    '--candidates', JSON.stringify([
      { componentKey: 'same', templateId: 't1' },
      { componentKey: 'same', templateId: 't2' },
    ]),
  ], { encoding: 'utf8' });
  assert.notEqual(badCandCli.status, 0, '重复 componentKey CLI 必须非零退出');
  assert.match(badCandCli.stderr, /重复|冲突/);
});

test('04c. CLI --out 安全守卫拒绝写入 reports/ 等受保护目录，且不污染仓库工作树', () => {
  assert.throws(() => validateOutputFilePath(path.join(AUDIT_ROOT, 'reports', 'evil.json')), /受保护/);
  assert.throws(() => validateOutputFilePath(path.join(AUDIT_ROOT, 'src', 'opt-in', 'config.mjs')), /受保护/);
  assert.throws(() => validateOutputFilePath(path.join(AUDIT_ROOT, 'out', 'not-json.txt')), /\.json/);
  assert.throws(() => validateOutputFilePath(path.join(AUDIT_ROOT, 'kernel', 'planner-out.json')), /受保护/);
  assert.throws(() => validateOutputFilePath(path.join(AUDIT_ROOT, 'package.json'), { force: true }), /受保护文件|\.json|已存在/);
  assert.throws(() => validateOutputFilePath(path.join(AUDIT_ROOT, 'package-lock.json'), { force: true }), /受保护文件/);
  assert.throws(() => validateOutputFilePath(path.join(AUDIT_ROOT, 'typora-baseline.json'), { force: true }), /受保护文件|已存在/);
  const protectedAttempt = spawnSync(process.execPath, [
    CLI_PATH,
    '--builtin-example', 'boxhead',
    '--out', path.join(AUDIT_ROOT, 'reports', 'opt-in-planner-should-not-exist.json'),
  ], { encoding: 'utf8' });
  assert.notEqual(protectedAttempt.status, 0);
  assert.equal(fs.existsSync(path.join(AUDIT_ROOT, 'reports', 'opt-in-planner-should-not-exist.json')), false);
});

test('05. planner-core.mjs 浏览器安全：纯 LF、0 个 node: 导入、无 eval/new Function/TextEncoder/Date.now/Math.random', async () => {
  const buf = fs.readFileSync(CORE_PATH);
  const raw = buf.toString('utf8');
  assert.equal(raw.includes('\r'), false, 'planner-core.mjs 必须为纯 LF 行尾');
  assert.equal(/(?:from|import)\s*['"]node:/.test(raw), false, '不得 import node: 内置模块');
  assert.equal(/(?:from|import)\s*['"](?:fs|path|os|child_process|crypto|url|http|https)(?:['"/])/.test(raw), false, '不得裸导入 Node 内置模块');
  assert.equal(/\brequire\s*\(/.test(raw), false, '不得使用 require');
  assert.equal(/\bprocess\s*\./.test(raw), false, '核心纯函数不得引用 process');
  assert.equal(/TextEncoder|TextDecoder/.test(raw), false, '不得依赖 TextEncoder/TextDecoder');
  assert.equal(/(?:^|[^\w$])eval\s*\(/m.test(raw), false, '不得使用 eval(');
  assert.equal(/new\s+Function\b/.test(raw), false, '不得使用 new Function');
  assert.equal(/Date\.now|new\s+Date\b|Math\.random/.test(raw), false, '不得使用非确定性时钟/随机源');
  assert.equal(/(?:^|[^\w$])window(?:[^\w$]|$)/m.test(raw), false, '不得引用全局 window');

  const coreUrl = pathToFileURL(CORE_PATH).href;
  const mod = await import(coreUrl);
  assert.equal(typeof mod.planOptInConfig, 'function');
  assert.equal(mod.PLANNER_VERSION, PLANNER_VERSION);
  assert.deepEqual([...KNOWN_GAME_IDS].sort(), [
    'boxhead', 'brick-breaker', 'clash-royale', 'crossy-road', 'flippy-knife',
    'fruit-ninja', 'metro-dash', 'random-dice', 'sheep-sheep',
  ].sort());
});
