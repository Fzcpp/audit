import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateOptInConfig } from '../../src/opt-in/config.mjs';
import { adaptAir1TemplateForRuntime } from '../../src/runtime/air1-runtime-bridge.mjs';
import { planOptInConfig } from '../../tools/opt-in-planner/planner-core.mjs';

const PLANNER_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'tools', 'opt-in-planner', 'planner-core.mjs');

function textAir1(overrides = {}) {
  const base = {
    templateIndex: 0,
    templateId: 0x200001,
    templateSourceId: 'src/cards.ts:20:1',
    variantKey: 'default',
    nodeCount: 4,
    flags: 0,
    defaultBytes: {
      f32: new Array(8).fill(0),
      u32: new Array(16).fill(0),
      u16: new Array(8).fill(1),
      u8: [],
    },
    slots: [
      { name: 'StateAt4', type: 'state', targetType: 'u32', byteOffset: 4, slotFlags: 0 },
      { name: 'TxtConflict', type: 'text', targetType: 'f32', byteOffset: 0, slotFlags: 0, contentByteOffset: 4 },
      { name: 'TxtOk', type: 'text', targetType: 'f32', byteOffset: 4, slotFlags: 1, intrinsicWidthIsolation: true, contentByteOffset: 12 },
    ],
  };
  return { ...base, ...overrides };
}

function runtimeIdOf(air1) {
  return `air1:${air1.templateSourceId}#${air1.variantKey}`;
}

test('R2-P2-1: sanitizeReasonText 已接线——报告脱敏、路径型 templateId 拒绝、无死代码', () => {
  const source = fs.readFileSync(PLANNER_PATH, 'utf8').replace(/\r\n?/g, '\n');
  const count = (source.match(/sanitizeReasonText\(/g) || []).length;
  assert.ok(count >= 2, `sanitizeReasonText 应有定义+接线调用，实际出现 ${count} 次（含定义）`);
  assert.match(source, /sanitizeReportStrings/);
  assert.match(source, /assertNoAbsolutePathLeak/);

  const air1 = textAir1();
  assert.ok(adaptAir1TemplateForRuntime(air1).slots.some((s) => s.name === 'TxtConflict'), 'bridge 实测显式冲突文本槽仍映射');

  const { config, report } = planOptInConfig({
    templates: [air1],
    gameId: 'clash-royale',
    candidates: [
      {
        componentKey: 'pathReasonComp',
        templateId: runtimeIdOf(air1),
        mode: 'auto',
        slots: [
          { name: 'TxtConflict', selector: 'D:\\secret\\cards.ts' },
          { name: 'TxtOk', fixedOuterFrame: true },
        ],
      },
    ],
  });
  assert.doesNotThrow(() => validateOptInConfig(config));
  const serialized = JSON.stringify({ config, report });
  assert.equal(serialized.includes('D:\\secret'), false, 'report/config 不应回显输入绝对路径');
  assert.equal(serialized.includes('secret'), false, '脱敏后不应残留路径片段');
  assert.ok(report.unmappedSlots.some((u) => u.slotName === 'TxtConflict' && u.reasonCode === 'invalid-slot-field'), '路径型 selector 应进 unmappedSlots 而非硬塞 config');
  assert.deepEqual(config.components.pathReasonComp.slots.map((s) => s.name), ['TxtOk']);

  assert.throws(
    () => planOptInConfig({
      candidates: [{ componentKey: 'badPathTpl', templateId: 'D:\\secret\\tpl.json', mode: 'off' }],
    }),
    /templateId.*绝对路径|拒绝.*templateId/,
  );
  assert.throws(
    () => planOptInConfig({
      templates: [{ templateId: '/home/user/secret/tpl', slots: [] }],
      candidates: [{ componentKey: 'badPathTpl2', templateId: '/home/user/secret/tpl' }],
    }),
    /templateId.*绝对路径|拒绝/,
  );
});

test('R2-P2-2a: 显式 contentByteOffset 与 state/image 冲突时与 bridge 一致仍映射（不再 content-offset-conflict 剔除）', () => {
  const air1 = textAir1();
  const rtNames = new Set(adaptAir1TemplateForRuntime(air1).slots.map((s) => s.name));
  assert.ok(rtNames.has('TxtConflict') && rtNames.has('TxtOk'));

  const { config, report } = planOptInConfig({
    templates: [air1],
    gameId: 'clash-royale',
    candidates: [
      { componentKey: 'conflictComp', templateId: runtimeIdOf(air1), mode: 'auto', slots: ['TxtConflict', 'TxtOk', 'StateAt4'] },
    ],
  });
  assert.doesNotThrow(() => validateOptInConfig(config));
  assert.deepEqual(config.components.conflictComp.slots.map((s) => s.name).sort(), ['StateAt4', 'TxtConflict', 'TxtOk']);
  assert.equal(
    report.unmappedSlots.some((u) => u.slotName === 'TxtConflict' && u.reasonCode === 'runtime-unmapped-content-offset-conflict'),
    false,
    '显式冲突不得再判 content-offset-conflict 剔除',
  );
});

test('R2-P2-2b: contentFieldPolicy shared/dedicated 与 textWidthFieldByteOffset 与 bridge 一致', () => {
  const sharedAir1 = {
    ...textAir1({ templateSourceId: 'src/shared.ts:1:1' }),
    slots: [
      { name: 'TxtA', type: 'text', targetType: 'f32', byteOffset: 0, slotFlags: 0 },
      { name: 'TxtB', type: 'text', targetType: 'u32', byteOffset: 4, slotFlags: 1, intrinsicWidthIsolation: true },
    ],
  };
  for (const policy of ['shared', 'shared-only', 'dedicated', 'dedicated-extension', 'first-fit', 'none']) {
    const rtNames = new Set(adaptAir1TemplateForRuntime(sharedAir1, { contentFieldPolicy: policy }).slots.map((s) => s.name));
    const { config, report } = planOptInConfig(
      {
        templates: [sharedAir1],
        gameId: 'clash-royale',
        candidates: [{ componentKey: `policy_${policy.replace(/[^A-Za-z0-9]/g, '')}`, templateId: runtimeIdOf(sharedAir1), mode: 'auto', slots: ['TxtA', 'TxtB'] }],
      },
      { air1BridgeOptions: { contentFieldPolicy: policy } },
    );
    assert.doesNotThrow(() => validateOptInConfig(config));
    const names = config.components[`policy_${policy.replace(/[^A-Za-z0-9]/g, '')}`].slots.map((s) => s.name).sort();
    assert.deepEqual(names, [...rtNames].sort(), `contentFieldPolicy=${policy} 时 planner 输出槽应与 bridge 一致（report=${JSON.stringify(report.unmappedSlots)}）`);
  }

  const widthAir1 = {
    ...textAir1({ templateSourceId: 'src/width.ts:1:1' }),
    slots: [
      { name: 'TxtU32', type: 'text', targetType: 'u32', byteOffset: 8, slotFlags: 1, intrinsicWidthIsolation: true },
    ],
  };
  {
    const rtNames = new Set(adaptAir1TemplateForRuntime(widthAir1, { textWidthFieldByteOffset: 16 }).slots.map((s) => s.name));
    assert.ok(rtNames.has('TxtU32'), 'bridge 用 textWidthFieldByteOffset 映射 u32 文本槽');
    const { config } = planOptInConfig(
      {
        templates: [widthAir1],
        gameId: 'clash-royale',
        candidates: [{ componentKey: 'widthComp', templateId: runtimeIdOf(widthAir1), mode: 'auto', slots: ['TxtU32'] }],
      },
      { air1BridgeOptions: { textWidthFieldByteOffset: 16 } },
    );
    assert.doesNotThrow(() => validateOptInConfig(config));
    assert.deepEqual(config.components.widthComp.slots.map((s) => s.name), ['TxtU32']);
  }
  {
    const rtNames = new Set(adaptAir1TemplateForRuntime(widthAir1, { synthesizeTextWidthFields: false, textWidthFieldByteOffset: 16 }).slots.map((s) => s.name));
    assert.ok(rtNames.has('TxtU32'));
    const rtNamesNoWidth = new Set(adaptAir1TemplateForRuntime(widthAir1, { synthesizeTextWidthFields: false }).slots.map((s) => s.name));
    assert.equal(rtNamesNoWidth.has('TxtU32'), false, 'bridge 无宽度字段且禁止合成时剔除');
    const { config, report } = planOptInConfig(
      {
        templates: [widthAir1],
        gameId: 'clash-royale',
        candidates: [{ componentKey: 'widthOffComp', templateId: runtimeIdOf(widthAir1), mode: 'auto', slots: ['TxtU32'] }],
      },
      { air1BridgeOptions: { synthesizeTextWidthFields: false } },
    );
    assert.doesNotThrow(() => validateOptInConfig(config));
    assert.deepEqual(config.components.widthOffComp.slots, []);
    assert.ok(report.unmappedSlots.some((u) => u.slotName === 'TxtU32'));
  }
});

test('R2-P2-2c（R3 复核）: 非法非整数显式偏移与 null/冲突选项与 bridge 一致（不静默回退合成）', () => {
  const mk = (slots) => ({ ...textAir1({ templateSourceId: 'src/bad-off.ts:1:1' }), slots });

  for (const bad of [4.5, 'x']) {
    const air1 = mk([
      { name: 'TxtBadContent', type: 'text', targetType: 'f32', byteOffset: 0, slotFlags: 0, contentByteOffset: bad },
    ]);
    const { config, report } = planOptInConfig({
      templates: [air1],
      gameId: 'clash-royale',
      candidates: [{ componentKey: 'badContentComp', templateId: runtimeIdOf(air1), mode: 'auto', slots: ['TxtBadContent'] }],
    });
    assert.doesNotThrow(() => validateOptInConfig(config));
    assert.deepEqual(config.components.badContentComp.slots, [], `contentByteOffset=${JSON.stringify(bad)} 应剔除而非回退 first-fit 映射`);
    assert.ok(report.unmappedSlots.some((u) => u.slotName === 'TxtBadContent'), '非法 contentByteOffset 应进 unmappedSlots');
  }

  for (const bad of [4.5, 'x']) {
    const air1 = mk([
      { name: 'TxtBadWidth', type: 'text', targetType: 'u32', byteOffset: 8, slotFlags: 1, intrinsicWidthIsolation: true, widthByteOffset: bad },
    ]);
    const { config, report } = planOptInConfig({
      templates: [air1],
      gameId: 'clash-royale',
      candidates: [{ componentKey: 'badWidthComp', templateId: runtimeIdOf(air1), mode: 'auto', slots: ['TxtBadWidth'] }],
    });
    assert.doesNotThrow(() => validateOptInConfig(config));
    assert.deepEqual(config.components.badWidthComp.slots, [], `widthByteOffset=${JSON.stringify(bad)} 应剔除而非合成宽度字段`);
    assert.ok(report.unmappedSlots.some((u) => u.slotName === 'TxtBadWidth'), '非法 widthByteOffset 应进 unmappedSlots');
  }

  {
    const air1 = mk([
      { name: 'TxtNullOpt', type: 'text', targetType: 'f32', byteOffset: 0, slotFlags: 0, contentByteOffset: 12 },
    ]);
    const { config, report } = planOptInConfig(
      {
        templates: [air1],
        gameId: 'clash-royale',
        candidates: [{ componentKey: 'nullOptComp', templateId: runtimeIdOf(air1), mode: 'auto', slots: ['TxtNullOpt'] }],
      },
      { air1BridgeOptions: { contentFieldByteOffset: null } },
    );
    assert.doesNotThrow(() => validateOptInConfig(config));
    assert.deepEqual(config.components.nullOptComp.slots, [], '选项 contentFieldByteOffset=null 是显式非法值，不应回退槽 contentByteOffset');
    assert.ok(report.unmappedSlots.some((u) => u.slotName === 'TxtNullOpt' && u.reasonCode === 'runtime-unmapped-invalid-content-offset'));
  }

  const conflictAir1 = mk([{ name: 'TxtC', type: 'text', targetType: 'f32', byteOffset: 0, slotFlags: 0 }]);
  assert.throws(
    () => planOptInConfig(
      {
        templates: [conflictAir1],
        gameId: 'clash-royale',
        candidates: [{ componentKey: 'conflictOptComp', templateId: runtimeIdOf(conflictAir1), mode: 'auto', slots: ['TxtC'] }],
      },
      { air1BridgeOptions: { contentFieldByteOffset: 12, contentByteOffset: 16 } },
    ),
    /contentFieldByteOffset.*contentByteOffset.*不一致|不一致.*content/,
  );
});

test('R2-P2-3: 抛错信息不含输入数组下标（乱序输入下相同）', () => {
  const probe = (candidates) => {
    try {
      planOptInConfig({ candidates });
      return null;
    } catch (e) {
      return e.message;
    }
  };
  const badKey = { componentKey: '  ', templateId: 't' };
  const good = { componentKey: 'goodComp', templateId: 'air1:tpl#v' };
  const msg1 = probe([badKey, good]);
  const msg2 = probe([good, badKey]);
  assert.ok(msg1 && msg2);
  assert.match(msg1, /candidates\[\]\.componentKey/);
  assert.equal(msg1, msg2, 'componentKey 抛错在乱序输入下应字节一致');
  assert.equal(/\[[0-9]+\]/.test(msg1), false, '抛错信息不得含数字下标');

  const notObject = () => {
    try {
      planOptInConfig({ candidates: ['x'] });
      return null;
    } catch (e) {
      return e.message;
    }
  };
  const m = notObject();
  assert.ok(m);
  assert.equal(/\[[0-9]+\]/.test(m), false, `candidates[] 类型抛错不得含数字下标，实际 ${m}`);

  const tplMsg = (templates) => {
    try {
      planOptInConfig({ templates, candidates: [{ componentKey: 'c1', templateId: 'air1:tpl#v' }] });
      return null;
    } catch (e) {
      return e.message;
    }
  };
  const t1 = tplMsg([{ slots: [] }, { templateId: 'air1:tpl#v', slots: [] }]);
  const t2 = tplMsg([{ templateId: 'air1:tpl#v', slots: [] }, { slots: [] }]);
  assert.ok(t1 && t2);
  assert.equal(t1, t2, '模板描述符抛错在乱序输入下应字节一致');
  assert.equal(/\[[0-9]+\]/.test(t1), false, `模板抛错不得含数字下标，实际 ${t1}`);
});
