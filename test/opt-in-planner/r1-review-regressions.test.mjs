import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  KNOWN_GAME_IDS,
  resolveComponentOptIn,
  validateOptInConfig,
} from '../../src/opt-in/config.mjs';
import { openTemplateDescriptors } from '../../src/ir-loader/load-template.mjs';
import { adaptAir1TemplateForRuntime } from '../../src/runtime/air1-runtime-bridge.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createOptInManager } from '../../src/opt-in/manager.mjs';
import { planOptInConfig } from '../../tools/opt-in-planner/planner-core.mjs';
import {
  AUDIT_ROOT,
  runCli,
  validateOutputFilePath,
} from '../../tools/opt-in-planner/run-opt-in-planner.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(TEST_DIR, '..', '..', 'tools', 'opt-in-planner', 'run-opt-in-planner.mjs');

function makeAir1Descriptor(overrides = {}) {
  return {
    templateIndex: 0,
    templateId: 0x100001,
    templateSourceId: 'src/cards.ts:10:1',
    variantKey: 'default',
    nodeCount: 4,
    flags: 0,
    defaultBytes: {
      f32: new Array(16).fill(0),
      u32: new Array(16).fill(0),
      u16: new Array(8).fill(1),
      u8: [],
    },
    slots: [
      { name: 'ProgIso', type: 'progress', targetType: 'f32', byteOffset: 0, slotFlags: 1 },
      { name: 'Vis32', type: 'visibility', targetType: 'u32', byteOffset: 4, slotFlags: 0 },
      { name: 'VisA', type: 'visibility', targetType: 'u16', byteOffset: 0, slotFlags: 0 },
      { name: 'VisB', type: 'visibility', targetType: 'u16', byteOffset: 2, slotFlags: 0 },
      { name: 'ProgMissingTarget', type: 'progress', byteOffset: 8, slotFlags: 0 },
      { name: 'GoodProg', type: 'progress', targetType: 'f32', byteOffset: 12, slotFlags: 0, min: 0, max: 1 },
      { name: 'IsoTitle', type: 'text', targetType: 'f32', byteOffset: 16, slotFlags: 1, intrinsicWidthIsolation: true },
    ],
    ...overrides,
  };
}

function runtimeIdOf(air1Desc) {
  return `air1:${air1Desc.templateSourceId}#${air1Desc.variantKey}`;
}

function writeForSlot(spec, index = 0) {
  const kind = spec.domKind || spec.type || 'text';
  if (kind === 'text') return { kind: 'text', slotName: spec.name, text: `标题-${index}` };
  if (kind === 'progress') return { kind: 'progress', slotName: spec.name, value: index % 2 === 0 ? 0.75 : 0.25 };
  if (kind === 'visibility') return { kind: 'visibility', slotName: spec.name, visible: index % 2 !== 0 };
  if (kind === 'state') return { kind: 'state', slotName: spec.name, stateId: 0, value: 0 };
  if (kind === 'attr') return { kind: 'attr', slotName: spec.name, attrName: spec.attrName || 'data-x', value: 'v1' };
  if (kind === 'style') return { kind: 'style', slotName: spec.name, prop: spec.prop || 'opacity', value: '0.8' };
  return { kind, slotName: spec.name, value: 1 };
}

test('R1-P1-1a: bridge slotMap 规则对齐——非文本 bit0=1、缺 targetType、u32 visibility、双 visibility 均不误入 slots 与 L1', async (t) => {
  await t.test('ProgIso(bit0=1) + u32 visibility + 双 visibility 槽 + 缺 targetType progress 综合反例', () => {
    const air1 = makeAir1Descriptor();
    const rtDesc = adaptAir1TemplateForRuntime(air1);
    const runtimeSlotNames = new Set(rtDesc.slots.map((s) => s.name));

    assert.ok(!runtimeSlotNames.has('ProgIso'), 'bridge 实测剔除 ProgIso');
    assert.ok(!runtimeSlotNames.has('Vis32'), 'bridge 实测剔除 u32 visibility');
    assert.ok(!runtimeSlotNames.has('VisB'), 'bridge 实测剔除非常规 offset 的 VisB');
    assert.ok(runtimeSlotNames.has('VisA'), 'bridge 映射第一个 conventional visibility VisA');
    assert.ok(runtimeSlotNames.has('GoodProg'), 'bridge 映射正常 progress');

    const { config, report } = planOptInConfig({
      templates: [air1],
      gameId: 'clash-royale',
      candidates: [
        { componentKey: 'badNumericAuto', templateId: runtimeIdOf(air1), mode: 'auto', slots: ['ProgIso', 'Vis32', 'VisB', 'ProgMissingTarget'] },
        { componentKey: 'badNumericExplicitIr', templateId: runtimeIdOf(air1), mode: 'ir', l1Allowed: true, slots: ['ProgIso', 'Vis32', 'VisB'] },
        { componentKey: 'mixedWithGood', templateId: runtimeIdOf(air1), mode: 'auto', slots: ['ProgIso', 'Vis32', 'VisB', 'GoodProg'] },
        { componentKey: 'allNumericAuto', templateId: runtimeIdOf(air1), mode: 'auto', slots: ['GoodProg', 'VisA'] },
      ],
    });

    assert.doesNotThrow(() => validateOptInConfig(config));
    const badAuto = config.components.badNumericAuto;
    assert.deepEqual(badAuto.slots, []);
    assert.equal(badAuto.mode, 'reconcile');
    assert.equal(badAuto.l1Allowed, false);

    const badIr = config.components.badNumericExplicitIr;
    assert.deepEqual(badIr.slots, []);
    assert.equal(badIr.l1Allowed, false);

    const mixed = config.components.mixedWithGood;
    assert.deepEqual(mixed.slots.map((s) => s.name), ['GoodProg']);
    assert.equal(mixed.mode, 'ir');
    assert.equal(mixed.l1Allowed, true);

    for (const key of Object.keys(config.components)) {
      for (const slot of config.components[key].slots) {
        assert.ok(runtimeSlotNames.has(slot.name), `config.slots 成员 ${slot.name} 必须在真实 runtime slotMap 中`);
      }
    }

    const unmappedNames = report.unmappedSlots.map((u) => `${u.componentKey}:${u.slotName}:${u.reasonCode}`);
    for (const name of ['ProgIso', 'Vis32', 'VisB', 'ProgMissingTarget']) {
      assert.ok(report.unmappedSlots.some((u) => u.slotName === name), `unmappedSlots 应报告 ${name}，实际 ${JSON.stringify(unmappedNames)}`);
    }

    const dualVisOnly = planOptInConfig({
      templates: [air1],
      candidates: [{ componentKey: 'dualVis', templateId: runtimeIdOf(air1), mode: 'auto', slots: ['VisA', 'VisB'] }],
    });
    assert.deepEqual(dualVisOnly.config.components.dualVis.slots.map((s) => s.name), ['VisA']);
    assert.equal(dualVisOnly.config.components.dualVis.l1Allowed, true);
    assert.ok(dualVisOnly.report.unmappedSlots.some((u) => u.slotName === 'VisB'));

    const progNoTargetExplicitTargetTypeCode = makeAir1Descriptor({
      templateSourceId: 'src/numeric.ts:1:1',
      slots: [
        { name: 'P_noTarget', type: 'progress', byteOffset: 0, slotFlags: 0 },
        { name: 'P_u32', type: 'progress', targetType: 'u32', byteOffset: 4, slotFlags: 0 },
        { name: 'P_f32_ok', type: 'progress', targetType: 'f32', byteOffset: 8, slotFlags: 0 },
        { name: 'V_u32', type: 'visibility', targetType: 'u32', byteOffset: 0, slotFlags: 0 },
      ],
    });
    const p2 = planOptInConfig({
      templates: [progNoTargetExplicitTargetTypeCode],
      candidates: [{ componentKey: 'pComp', templateId: 'air1:src/numeric.ts:1:1#default', slots: ['P_noTarget', 'P_u32', 'P_f32_ok', 'V_u32'] }],
    });
    assert.deepEqual(p2.config.components.pComp.slots.map((s) => s.name), ['P_f32_ok']);
    assert.equal(p2.config.components.pComp.l1Allowed, true);
  });

  await t.test('真实 adaptAir1TemplateForRuntime + createRuntime + createOptInManager：每个输出 slots 成员更新均不抛 unknown slot / 不触发 L3', () => {
    const air1 = makeAir1Descriptor();
    const rtDesc = adaptAir1TemplateForRuntime(air1);
    const { config } = planOptInConfig({
      templates: [air1],
      gameId: 'clash-royale',
      candidates: [
        { componentKey: 'badNumericAuto', templateId: runtimeIdOf(air1), mode: 'auto', slots: ['ProgIso', 'Vis32', 'VisB'] },
        { componentKey: 'badNumericIrKept', templateId: runtimeIdOf(air1), mode: 'ir', slots: ['ProgIso', 'Vis32', 'VisB'], preserveIrMode: true },
        { componentKey: 'goodProgressOnly', templateId: runtimeIdOf(air1), mode: 'auto', slots: ['GoodProg'] },
        { componentKey: 'goodVisibilityOnly', templateId: runtimeIdOf(air1), mode: 'auto', slots: ['VisA'] },
        { componentKey: 'isolatedTextFixedFrame', templateId: runtimeIdOf(air1), mode: 'auto', fixedOuterFrame: true, slots: ['IsoTitle'] },
      ],
    });

    assert.equal(config.components.goodProgressOnly.mode, 'ir');
    assert.equal(config.components.goodProgressOnly.l1Allowed, true);
    assert.equal(config.components.goodVisibilityOnly.mode, 'ir');
    assert.equal(config.components.goodVisibilityOnly.l1Allowed, true);

    const runtime = createRuntime({
      templates: [rtDesc],
      advanceProvider: (text) => ({ width: Math.min(80, 64 + String(text).length * 4), lineCount: 1 }),
      textSlotFrame: { fixedFrameWidth: true, widthTolerancePx: 0, fixedLineCount: 1 },
    });
    const l2Writes = [];
    const manager = createOptInManager({
      config,
      runtime,
      onL2SetText: (text) => { l2Writes.push(['text', text]); return { ok: true }; },
      onL2Delta: (ctx) => { l2Writes.push(['delta', ctx.slotName]); return { ok: true }; },
      adapter: {
        writeNative: () => ({ ok: true }),
        setTextContent: () => ({ ok: true }),
      },
      clock: (() => { let t0 = 1000; return () => { t0 += 1; return t0; }; })(),
    });

    for (const [componentKey, comp] of Object.entries(config.components)) {
      const reg = manager.registerComponent({
        componentKey,
        gameId: 'clash-royale',
        templateDescriptor: rtDesc,
        host: { id: `host-${componentKey}` },
        initialHtml: '<div>old</div>',
      });
      if (comp.mode !== 'off') assert.equal(reg.engaged, true, `${componentKey} 应 engaged`);

      comp.slots.forEach((spec, idx) => {
        const write = writeForSlot(spec, idx);
        const out = manager.applyDomWrite(componentKey, write);
        assert.notEqual(out.tier, 3, `${componentKey}/${spec.name} 不应触发 L3: ${JSON.stringify(out)}`);
        assert.equal(String(out.reason || '').includes('unknown slot'), false, `不得出现 unknown slot: ${JSON.stringify(out)}`);
        assert.equal(Boolean(out.pinnedL3), false, `${componentKey}/${spec.name} 不应被熔断钉死`);
        assert.ok(out.tier === 1 || out.tier === 2, `tier 应为 1 或 2: ${JSON.stringify(out)}`);
      });

      if (comp.l1Allowed === true && comp.slots.length > 0) {
        const spec = comp.slots[0];
        const l1Out = manager.applyDomWrite(componentKey, writeForSlot(spec, 99));
        assert.equal(l1Out.tier, 1, `${componentKey} 的 L1 准入槽应真实走通 tier 1 直写: ${JSON.stringify(l1Out)}`);
      }
    }

    // 连续写多次确认不会累计 L3 触发 6 次熔断
    for (let round = 0; round < 10; round += 1) {
      const out = manager.applyDomWrite('goodProgressOnly', { kind: 'progress', slotName: 'GoodProg', value: round % 2 === 0 ? 0.2 : 0.9 });
      assert.equal(out.tier, 1);
    }
    const status = manager.getStatus ? manager.getStatus('badNumericIrKept') : null;
    void status;
  });
});

test('R1-P1-2: __proto__/constructor/prototype 显式中文拒绝；toString/valueOf 与 stateMap/knownTemplates 自洽且过权威校验', () => {
  assert.throws(
    () => planOptInConfig({
      gameId: 'clash-royale',
      candidates: [{ componentKey: '__proto__', templateId: 't1', slots: [] }],
    }),
    /__proto__/,
  );

  const protoObjInput = JSON.parse('{"gameId":"clash-royale","components":{"__proto__":{"templateId":"t1","mode":"reconcile"}}}');
  assert.throws(() => planOptInConfig(protoObjInput), /__proto__/);

  for (const reserved of ['constructor', 'prototype']) {
    assert.throws(
      () => planOptInConfig({
        gameId: 'clash-royale',
        candidates: [{ componentKey: reserved, templateId: 't1', slots: [] }],
      }),
      new RegExp(reserved),
      `${reserved} 是 M154 validateOptInConfig 保留键，planner 必须显式拒绝`,
    );
    assert.throws(
      () => planOptInConfig({
        gameId: 'clash-royale',
        components: { [reserved]: { templateId: 't1', mode: 'reconcile' } },
      }),
      new RegExp(reserved),
      `${reserved} 作为 components 映射键也必须显式拒绝`,
    );
  }

  const protoStateMap = JSON.parse('{"normal":1,"__proto__":"mapped-proto"}');
  const { config, report } = planOptInConfig({
    gameId: 'boxhead',
    templates: [{
      templateId: 'tpl-proto-safe',
      defaultBytes: { f32: [0, 0], u32: [0, 0, 0, 0], u16: [1], u8: [] },
      slots: [
        { name: 'st', type: 'state', targetType: 'u32', byteOffset: 0, slotFlags: 0, stateIds: [0, 1] },
        { name: 'hp', type: 'progress', targetType: 'f32', byteOffset: 0, slotFlags: 0 },
      ],
    }],
    candidates: [
      { componentKey: 'protoSafeComp', templateId: 'tpl-proto-safe', mode: 'reconcile', slots: [{ name: 'st', stateMap: protoStateMap }] },
      { componentKey: 'toString', templateId: 'tpl-proto-safe', mode: 'ir', l1Allowed: false, slots: ['hp'], knownTemplates: JSON.parse('{"__proto__":"air1:proto-tpl#v","a":"air1:a#b"}') },
      { componentKey: 'valueOf', templateId: 'tpl-proto-safe', mode: 'reconcile', slots: ['hp'] },
    ],
  });

  const validated = validateOptInConfig(config);
  assert.deepEqual(Object.keys(config.components).sort(), ['protoSafeComp', 'toString', 'valueOf']);
  assert.equal(Object.keys(config.components).length, report.summary.plannedComponentCount);
  assert.equal(Object.keys(validated.components).length, report.summary.plannedComponentCount);

  const stSpec = config.components.protoSafeComp.slots[0];
  assert.ok(Object.prototype.hasOwnProperty.call(stSpec.stateMap, '__proto__'));
  assert.equal(stSpec.stateMap.__proto__, 'mapped-proto');
  const roundTrippedStateMap = JSON.parse(JSON.stringify(stSpec.stateMap));
  assert.ok(Object.prototype.hasOwnProperty.call(roundTrippedStateMap, '__proto__'));

  const kt = config.components.toString.knownTemplates;
  assert.ok(Object.prototype.hasOwnProperty.call(kt, '__proto__'));
  assert.equal(kt.__proto__.templateId, 'air1:proto-tpl#v');
  assert.equal(kt.a.templateId, 'air1:a#b');

  for (const key of ['protoSafeComp', 'toString', 'valueOf']) {
    assert.equal(resolveComponentOptIn(validated, 'boxhead', key).engaged, true, `${key} 在 boxhead 下应 engaged`);
    assert.equal(resolveComponentOptIn(validated, 'clash-royale', key).engaged, false, `${key} 在未启用游戏下不应 engaged`);
  }

  const rtDesc = adaptAir1TemplateForRuntime({
    templateSourceId: 'proto-safe',
    variantKey: 'default',
    defaultBytes: { f32: [0, 0], u32: [0, 0], u16: [1], u8: [] },
    slots: [{ name: 'hp', type: 'progress', targetType: 'f32', byteOffset: 0 }],
  });
  const mgr = createOptInManager({
    config: {
      version: 1,
      enabled: true,
      enabledGames: ['boxhead'],
      components: Object.defineProperties({}, {
        protoSafeComp: { value: { templateId: rtDesc.templateId, mode: 'reconcile', l1Allowed: false, slots: [{ name: 'hp', type: 'progress', domKind: 'progress' }] }, enumerable: true },
        toString: { value: { templateId: rtDesc.templateId, mode: 'reconcile', l1Allowed: false, slots: [{ name: 'hp', type: 'progress', domKind: 'progress' }] }, enumerable: true },
      }),
    },
    runtime: createRuntime({ templates: [rtDesc] }),
    onL2Delta: () => ({ ok: true }),
    adapter: { writeNative: () => ({ ok: true }) },
  });
  for (const key of ['protoSafeComp', 'toString']) {
    const reg = mgr.registerComponent({ componentKey: key, gameId: 'boxhead', templateDescriptor: rtDesc, host: { key } });
    assert.equal(reg.engaged, true);
    const w = mgr.applyDomWrite(key, { kind: 'progress', slotName: 'hp', value: 0.33 });
    assert.equal(w.tier, 2);
  }
});

test('R1-P1-3: candidate.gameId 与 enabledGames/gameId 一致、off 简写转换、allowedGames 严格限定 KNOWN_GAME_IDS', () => {
  const tpl = (id) => ({
    templateId: id,
    defaultBytes: { f32: [0, 0, 0, 0], u32: [0, 0], u16: [1], u8: [] },
    slots: [{ name: 'hp', type: 'progress', targetType: 'f32', byteOffset: 0 }],
  });

  const singleBox = planOptInConfig({
    templates: [tpl('tpl-box')],
    candidates: [{ componentKey: 'c1', gameId: 'boxhead', templateId: 'tpl-box', slots: ['hp'] }],
  });
  assert.doesNotThrow(() => validateOptInConfig(singleBox.config));
  assert.deepEqual(singleBox.config.enabledGames, ['boxhead']);
  assert.equal(singleBox.config.gameId, 'boxhead');
  const vBox = validateOptInConfig(singleBox.config);
  assert.equal(resolveComponentOptIn(vBox, 'boxhead', 'c1').engaged, true);
  assert.equal(resolveComponentOptIn(vBox, 'clash-royale', 'c1').engaged, false);
  assert.equal(resolveComponentOptIn(vBox, 'clash-royale', 'c1').reason, 'game-not-enabled');

  const multi = planOptInConfig({
    templates: [tpl('tpl-multi')],
    candidates: [
      { componentKey: 'cBox', gameId: 'boxhead', templateId: 'tpl-multi', slots: ['hp'] },
      { componentKey: 'cClash', gameId: 'clash-royale', templateId: 'tpl-multi', slots: ['hp'] },
    ],
  });
  assert.doesNotThrow(() => validateOptInConfig(multi.config));
  assert.deepEqual(multi.config.enabledGames, ['boxhead', 'clash-royale']);
  assert.equal('gameId' in multi.config, false, '多游戏配置不带单游戏 config.gameId 限制，避免 isOptInEnabledForGame 拦截另一游戏');
  const vMulti = validateOptInConfig(multi.config);
  assert.equal(resolveComponentOptIn(vMulti, 'boxhead', 'cBox').engaged, true);
  assert.equal(resolveComponentOptIn(vMulti, 'clash-royale', 'cClash').engaged, true);
  assert.equal(resolveComponentOptIn(vMulti, 'fruit-ninja', 'cBox').engaged, false);

  const explicitRootGame = planOptInConfig({
    gameId: 'clash-royale',
    templates: [tpl('tpl-mix')],
    candidates: [
      { componentKey: 'a', gameId: 'boxhead', templateId: 'tpl-mix', slots: ['hp'] },
      { componentKey: 'b', templateId: 'tpl-mix', slots: ['hp'] },
    ],
  });
  assert.ok(explicitRootGame.config.enabledGames.includes('boxhead'));
  assert.ok(explicitRootGame.config.enabledGames.includes('clash-royale'));
  assert.equal('gameId' in explicitRootGame.config, false);

  const offPlan = planOptInConfig({
    gameId: 'clash-royale',
    components: {
      offFalse: false,
      offString: 'off',
      offObj: { mode: 'off' },
    },
  });
  assert.doesNotThrow(() => validateOptInConfig(offPlan.config));
  for (const key of ['offFalse', 'offString', 'offObj']) {
    const entry = offPlan.config.components[key];
    assert.equal(entry.mode, 'off');
    assert.deepEqual(entry.slots, []);
    assert.equal(typeof entry.templateId, 'string');
    assert.ok(entry.templateId.length > 0);
    assert.equal(entry.l1Allowed, false);
  }
  assert.equal(offPlan.config.components.offFalse.templateId, '__disabled__');
  assert.equal(offPlan.report.summary.plannedComponentCount, 3);
  assert.equal(offPlan.report.summary.modeCounts.off, 3);

  for (const badAllowed of [['my-custom-game'], ['boxhead', 'not-real'], []]) {
    assert.throws(() => planOptInConfig({ gameId: 'boxhead', allowedGames: badAllowed, candidates: [{ componentKey: 'a', templateId: 't' }] }), /allowedGames|KNOWN_GAME_IDS/);
    assert.throws(() => planOptInConfig({ gameId: 'boxhead', candidates: [{ componentKey: 'a', templateId: 't' }] }, { allowedGames: badAllowed }), /allowedGames|KNOWN_GAME_IDS/);
  }

  const goodAllowed = planOptInConfig({ gameId: 'boxhead', candidates: [{ componentKey: 'a', templateId: 't' }] }, { allowedGames: ['boxhead'] });
  assert.doesNotThrow(() => validateOptInConfig(goodAllowed.config));
  assert.ok(KNOWN_GAME_IDS.includes('boxhead'));
});

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function shuffled(arr, rand) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

test('R1-P1-4: 完整乱序确定性——空/重复槽排列、templates 下标、20 次随机洗牌 templates/slots/candidates 字节一致', () => {
  const a1 = planOptInConfig({
    templates: [],
    candidates: [{ componentKey: 'c', templateId: 't1', slots: ['', '  '] }],
  });
  const a2 = planOptInConfig({
    templates: [],
    candidates: [{ componentKey: 'c', templateId: 't1', slots: ['  ', ''] }],
  });
  assert.equal(JSON.stringify(a1), JSON.stringify(a2), "['', '  '] 与 ['  ', ''] 必须字节级一致");

  const b1 = planOptInConfig({ candidates: [{ componentKey: 'c', templateId: 't1', slots: ['a', 'x', 'a'] }] });
  const b2 = planOptInConfig({ candidates: [{ componentKey: 'c', templateId: 't1', slots: ['a', 'a', 'x'] }] });
  assert.equal(JSON.stringify(b1), JSON.stringify(b2), "['a','x','a'] 与 ['a','a','x'] 必须字节级一致");
  for (const u of a1.report.unmappedSlots.concat(b1.report.unmappedSlots)) {
    assert.equal('index' in u, false, 'unmappedSlots 不携带输入原始下标');
  }

  const baseTemplates = [
    {
      templateId: 'tpl-det-1',
      gameId: 'clash-royale',
      defaultBytes: { f32: [0, 0, 0, 0], u32: [0, 0], u16: [1, 1], u8: [] },
      slots: [
        { name: 'hp', type: 'progress', targetType: 'f32', byteOffset: 0 },
        { name: 'vis', type: 'visibility', targetType: 'u16', byteOffset: 0 },
      ],
    },
    {
      templateId: 'tpl-det-2',
      gameId: 'boxhead',
      slots: [
        { name: 'txt', type: 'text', targetType: 'f32', byteOffset: 0, slotFlags: 0 },
      ],
    },
    {
      templateId: 'tpl-det-1',
      gameId: 'clash-royale',
      m0aSlotCounts: { TextSlot: 0, ProgressSlot: 1 },
      slots: [
        { name: 'hp', type: 'progress', targetType: 'f32', byteOffset: 0, m0aSlotType: 'ProgressSlot' },
      ],
    },
  ];
  const baseCandidates = [
    { componentKey: 'zeta', gameId: 'boxhead', templateId: 'tpl-det-2', slots: ['missingZ', 'txt', '', 'missingA', 'missingA'] },
    { componentKey: 'alpha', gameId: 'clash-royale', templateId: 'tpl-det-1', slots: ['hp', 'hp', 'nope', 'vis', 'nope', ''] },
  ];

  const reference = JSON.stringify(planOptInConfig({ templates: baseTemplates, candidates: baseCandidates }));
  const rand = lcg(20261225);
  for (let iter = 0; iter < 20; iter += 1) {
    const permuted = {
      templates: shuffled(baseTemplates, rand),
      candidates: shuffled(baseCandidates, rand).map((c) => ({ ...c, slots: shuffled(c.slots, rand) })),
    };
    const got = JSON.stringify(planOptInConfig(permuted));
    assert.equal(got, reference, `第 ${iter} 次洗牌后 {config, report} 必须字节级一致`);
  }
});

test('R1-P2-1: --out 防覆盖（--force 才覆盖）、保护 package.json/kernel、realpath 防符号链接越界', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'optin-planner-safe-out-'));
  try {
    const outFile = path.join(tmpDir, 'planner-config.json');
    const candJson = JSON.stringify([{ componentKey: 'c1', templateId: 't1' }]);

    const first = runCli(['--candidates', candJson, '--game', 'boxhead', '--out', outFile], { stdout: () => {}, stderr: () => {} });
    assert.equal(first.exitCode, 0);
    const firstContent = fs.readFileSync(outFile, 'utf8');
    assert.ok(firstContent.length > 0);

    assert.throws(() => validateOutputFilePath(outFile), /已存在|--force/);
    assert.throws(
      () => runCli(['--candidates', candJson, '--game', 'boxhead', '--out', outFile], { stdout: () => {}, stderr: () => {} }),
      /已存在|--force/,
    );
    assert.equal(fs.readFileSync(outFile, 'utf8'), firstContent, '拒绝覆盖时原文件内容不变');

    const forced = runCli(['--candidates', candJson, '--game', 'boxhead', '--out', outFile, '--force'], { stdout: () => {}, stderr: () => {} });
    assert.equal(forced.exitCode, 0);
    assert.doesNotThrow(() => validateOptInConfig(JSON.parse(fs.readFileSync(outFile, 'utf8')).config));

    const protectedExisting = path.join(tmpDir, 'package.json');
    fs.writeFileSync(protectedExisting, '{"name":"do-not-touch"}', 'utf8');
    assert.throws(() => validateOutputFilePath(protectedExisting, { force: true }), /受保护|已存在/);

    assert.throws(() => validateOutputFilePath(path.join(AUDIT_ROOT, 'kernel', 'escape.json'), { force: true }), /受保护/);
    assert.throws(() => validateOutputFilePath(path.join(AUDIT_ROOT, 'package.json'), { force: true }), /受保护|\.json/);
    assert.throws(() => validateOutputFilePath(path.join(AUDIT_ROOT, 'package-lock.json'), { force: true }), /受保护/);
    assert.throws(() => validateOutputFilePath(path.join(AUDIT_ROOT, 'typora-baseline.json'), { force: true }), /受保护/);

    const linkDir = path.join(tmpDir, 'junction-to-src');
    let linkCreated = false;
    try {
      fs.symlinkSync(path.join(AUDIT_ROOT, 'src'), linkDir, 'junction');
      linkCreated = true;
    } catch (err) {
      t.diagnostic(`junction 创建不可用，跳过链接场景: ${err.message}`);
    }
    if (linkCreated) {
      const throughLink = path.join(linkDir, 'opt-in-planner-junction-escape.json');
      assert.equal(fs.existsSync(throughLink), false);
      assert.throws(() => validateOutputFilePath(throughLink, { force: true }), /受保护|真实路径/);
      assert.equal(fs.existsSync(throughLink), false);
    }

    const safeOutSubdir = path.join(tmpDir, 'nested', 'out.json');
    const run1 = spawnSync(process.execPath, [CLI_PATH, '--candidates', candJson, '--out', safeOutSubdir], { encoding: 'utf8' });
    assert.equal(run1.status, 0, run1.stderr);
    const run2 = spawnSync(process.execPath, [CLI_PATH, '--candidates', candJson, '--out', safeOutSubdir], { encoding: 'utf8' });
    assert.notEqual(run2.status, 0, '第二次写同一文件不带 --force 必须非零退出');
    assert.match(run2.stderr, /--force|已存在/);
    const run3 = spawnSync(process.execPath, [CLI_PATH, '--candidates', candJson, '--out', safeOutSubdir, '--force'], { encoding: 'utf8' });
    assert.equal(run3.status, 0, run3.stderr);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R1-P2-2: --candidates 文件内 templates / templateDescriptors 合并读取，不再 slot-not-found', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'optin-planner-cand-file-'));
  try {
    const tpl = {
      templateId: 'inline-file-tpl',
      defaultBytes: { f32: [0, 0, 0, 0], u32: [0, 0], u16: [1], u8: [] },
      slots: [{ name: 'fileOnlyHp', type: 'progress', targetType: 'f32', byteOffset: 0, slotFlags: 0 }],
    };
    const candFile = path.join(tmpDir, 'candidates-with-templates.json');
    fs.writeFileSync(candFile, JSON.stringify({
      gameId: 'boxhead',
      templates: [tpl],
      candidates: [
        { componentKey: 'fromFileTpl', templateId: 'inline-file-tpl', slots: ['fileOnlyHp', 'notThere'] },
      ],
    }), 'utf8');

    const result = runCli(['--candidates', candFile], { stdout: () => {}, stderr: () => {} });
    assert.equal(result.exitCode, 0);
    assert.doesNotThrow(() => validateOptInConfig(result.result.config));
    assert.deepEqual(result.result.config.components.fromFileTpl.slots.map((s) => s.name), ['fileOnlyHp']);
    assert.equal(result.result.config.gameId, 'boxhead');
    assert.ok(result.result.report.unmappedSlots.some((u) => u.slotName === 'notThere' && u.reasonCode === 'slot-not-found'));
    assert.ok(!result.result.report.unmappedSlots.some((u) => u.slotName === 'fileOnlyHp'));

    const descFile = path.join(tmpDir, 'candidates-with-descriptors.json');
    fs.writeFileSync(descFile, JSON.stringify({
      templateDescriptors: [tpl],
      candidates: [{ componentKey: 'fromDesc', templateId: 'inline-file-tpl', slots: ['fileOnlyHp'] }],
    }), 'utf8');
    const result2 = runCli(['--candidates', descFile], { stdout: () => {}, stderr: () => {} });
    assert.equal(result2.exitCode, 0);
    assert.deepEqual(result2.result.config.components.fromDesc.slots.map((s) => s.name), ['fileOnlyHp']);

    const offMapFile = path.join(tmpDir, 'candidates-off-map.json');
    fs.writeFileSync(offMapFile, JSON.stringify({ gameId: 'boxhead', components: { disabledA: false, disabledB: 'off' } }), 'utf8');
    const result3 = runCli(['--candidates', offMapFile], { stdout: () => {}, stderr: () => {} });
    assert.equal(result3.exitCode, 0);
    assert.equal(result3.result.config.components.disabledA.mode, 'off');
    assert.equal(result3.result.config.components.disabledB.mode, 'off');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R1-P2-3 / P2-4 / P2-5: knownTemplates 非 HTML 字符串转 {templateId}、auto 尊重 l1Allowed:false、preserve 优先级矩阵', () => {
  const tpl = {
    templateId: 'tpl-p2',
    defaultBytes: { f32: [0, 0, 0, 0], u32: [0, 0], u16: [1], u8: [] },
    slots: [{ name: 'hp', type: 'progress', targetType: 'f32', byteOffset: 0, slotFlags: 0 }],
  };
  const nonIsolatedTpl = {
    templateId: 'tpl-p2-text',
    defaultBytes: { f32: [0, 0, 0, 0], u32: [0, 0], u16: [1], u8: [] },
    slots: [{ name: 'txt', type: 'text', targetType: 'f32', byteOffset: 0, slotFlags: 0 }],
  };

  const p23 = planOptInConfig({
    templates: [tpl],
    candidates: [{
      componentKey: 'kt',
      templateId: 'tpl-p2',
      slots: ['hp'],
      knownTemplates: ['air1:foo#bar', 'plain-template-id'],
    }],
  });
  assert.deepEqual(p23.config.components.kt.knownTemplates, [
    { templateId: 'air1:foo#bar' },
    { templateId: 'plain-template-id' },
  ]);
  for (const item of p23.config.components.kt.knownTemplates) assert.equal(typeof item, 'object');

  const p24 = planOptInConfig({
    templates: [tpl],
    candidates: [{ componentKey: 'noL1', templateId: 'tpl-p2', mode: 'auto', l1Allowed: false, slots: ['hp'] }],
  });
  assert.equal(p24.config.components.noL1.mode, 'reconcile');
  assert.equal(p24.config.components.noL1.l1Allowed, false);

  const baseCandidate = { componentKey: 'preserveCase', templateId: 'tpl-p2-text', mode: 'ir', slots: ['txt'] };
  const matrix = [
    { opt: true, cand: true, expected: 'ir' },
    { opt: true, cand: false, expected: 'ir' },
    { opt: false, cand: true, expected: 'reconcile' },
    { opt: false, cand: false, expected: 'reconcile' },
  ];
  for (const row of matrix) {
    const r = planOptInConfig(
      { templates: [nonIsolatedTpl], candidates: [{ ...baseCandidate, preserveIrMode: row.cand }] },
      { preserveExplicitIr: row.opt },
    );
    assert.equal(r.config.components.preserveCase.mode, row.expected, `options=${row.opt}, candidate=${row.cand} -> ${row.expected}`);
    assert.equal(r.config.components.preserveCase.l1Allowed, false);
    assert.doesNotThrow(() => validateOptInConfig(r.config));
  }

  assert.equal(
    planOptInConfig({ templates: [nonIsolatedTpl], candidates: [{ ...baseCandidate, preserveIrMode: false }] }).config.components.preserveCase.mode,
    'reconcile',
    '仅 candidate.preserveIrMode=false 时也应生效降级 reconcile',
  );
  assert.equal(
    planOptInConfig({ templates: [nonIsolatedTpl], candidates: [baseCandidate] }, { preserveExplicitIr: false }).config.components.preserveCase.mode,
    'reconcile',
    '仅 options.preserveExplicitIr=false 时也应生效降级 reconcile',
  );
  assert.equal(
    planOptInConfig({ templates: [nonIsolatedTpl], candidates: [baseCandidate] }).config.components.preserveCase.mode,
    'ir',
    '默认 preserve 为 true 时保留显式 mode=ir（l1Allowed=false）',
  );
});

test('R1-extra: 真实 compiled-ir 输出每个 slots 成员都在对应 .air1 bridge slotMap 中，且真实 manager 更新不触发 unknown slot', (t) => {
  const manifestPath = path.join(AUDIT_ROOT, 'reports', 'compiled-ir', 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    t.skip('本环境未包含 reports/compiled-ir/manifest.json');
    return;
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const gid of ['clash-royale', 'boxhead', 'brick-breaker']) {
    const game = manifest.games && manifest.games.find((g) => g.gameId === gid);
    if (!game || typeof game.file !== 'string') continue;
    const binPath = path.resolve(path.dirname(manifestPath), game.file);
    if (!fs.existsSync(binPath)) continue;
    const air1Bytes = fs.readFileSync(binPath);
    const runtimeById = new Map();
    const rtDescById = new Map();
    const rawDescs = openTemplateDescriptors(air1Bytes);
    for (const raw of rawDescs) {
      const rtDesc = adaptAir1TemplateForRuntime(raw);
      const id = `air1:${raw.templateSourceId}#${raw.variantKey}`;
      runtimeById.set(id, new Set(rtDesc.slots.map((s) => s.name)));
      rtDescById.set(id, rtDesc);
    }

    const { config } = planOptInConfig({ manifest, gameId: gid }, { builtinExample: gid });
    assert.doesNotThrow(() => validateOptInConfig(config));
    assert.equal(JSON.stringify(config).includes('D:\\'), false, 'config 不泄漏绝对路径');

    for (const [componentKey, entry] of Object.entries(config.components)) {
      const allowedNames = runtimeById.get(entry.templateId);
      assert.ok(allowedNames, `component ${componentKey} templateId ${entry.templateId} 应对应真实 bridge 模板`);
      for (const spec of entry.slots) {
        assert.ok(allowedNames.has(spec.name), `${gid}/${componentKey} 槽 ${spec.name} 必须在真实 runtime slotMap 中`);
      }

      if (entry.slots.length > 0 && entry.mode !== 'off') {
        const matchedDesc = rtDescById.get(entry.templateId);
        const runtime = createRuntime({ templates: [matchedDesc] });
        const manager = createOptInManager({
          config,
          runtime,
          onL2SetText: () => ({ ok: true }),
          onL2Delta: () => ({ ok: true }),
          adapter: { writeNative: () => ({ ok: true }) },
        });
        const reg = manager.registerComponent({ componentKey, gameId: gid, templateDescriptor: matchedDesc, host: { id: componentKey } });
        assert.equal(reg.engaged, true);
        entry.slots.forEach((spec, idx) => {
          const out = manager.applyDomWrite(componentKey, writeForSlot(spec, idx));
          assert.notEqual(out.tier, 3, `${gid}/${componentKey}/${spec.name} 不得触发 L3: ${JSON.stringify(out)}`);
          assert.equal(String(out.reason || '').includes('unknown slot'), false);
        });
      }
    }
  }
});
