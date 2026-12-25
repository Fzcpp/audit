import test from 'node:test';
import assert from 'node:assert/strict';

import { validateOptInConfig } from '../../src/opt-in/config.mjs';
import { planOptInConfig } from '../../tools/opt-in-planner/planner-core.mjs';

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
      { name: 'TxtOk', type: 'text', targetType: 'f32', byteOffset: 4, slotFlags: 1, intrinsicWidthIsolation: true, contentByteOffset: 12 },
    ],
  };
  return { ...base, ...overrides };
}

test('R3-P2-1: 派生/嵌入绝对路径的 templateId 不得进入 config', () => {
  const secretAir1 = textAir1({ templateSourceId: '/home/user/secret/cards.ts:1:1' });
  const derivedId = `air1:${secretAir1.templateSourceId}#${secretAir1.variantKey}`;
  const attempts = [
    ['derived templateSourceId', () => planOptInConfig({
      templates: [secretAir1],
      gameId: 'clash-royale',
      candidates: [{ componentKey: 'derivedComp', templateId: derivedId, mode: 'auto', slots: ['TxtOk'] }],
    })],
    ['derived via templateDescriptor', () => planOptInConfig({
      gameId: 'clash-royale',
      candidates: [{ componentKey: 'derivedComp2', templateDescriptor: secretAir1, mode: 'auto', slots: ['TxtOk'] }],
    })],
    ['derived via templates only', () => planOptInConfig({
      templates: [secretAir1],
      gameId: 'clash-royale',
      candidates: [{ componentKey: 'derivedComp3', templateSourceId: secretAir1.templateSourceId, variantKey: 'default', mode: 'auto', slots: ['TxtOk'] }],
    })],
    ['explicit embedded templateId', () => planOptInConfig({
      templates: [textAir1()],
      gameId: 'clash-royale',
      candidates: [{ componentKey: 'embeddedComp', templateId: 'air1:/home/user/secret#v', mode: 'auto', slots: ['TxtOk'] }],
    })],
    ['off shorthand embedded templateId', () => planOptInConfig({
      candidates: [{ componentKey: 'offEmbeddedComp', templateId: 'air1:/home/user/secret#v', mode: 'off' }],
    })],
    ['windows embedded templateId', () => planOptInConfig({
      candidates: [{ componentKey: 'winEmbeddedComp', templateId: 'air1:D:\\secret\\tpl#v', mode: 'reconcile' }],
    })],
    ['file url embedded templateId', () => planOptInConfig({
      candidates: [{ componentKey: 'fileEmbeddedComp', templateId: 'air1:file:///home/user/secret#v', mode: 'reconcile' }],
    })],
    ['knownTemplates embedded path', () => planOptInConfig({
      templates: [textAir1()],
      gameId: 'clash-royale',
      candidates: [{
        componentKey: 'knownPathComp',
        templateId: 'air1:src/cards.ts:20:1#default',
        mode: 'auto',
        slots: ['TxtOk'],
        knownTemplates: ['air1:/home/user/secret#v'],
      }],
    })],
    ['fragmentSlotName embedded path', () => planOptInConfig({
      templates: [textAir1()],
      gameId: 'clash-royale',
      candidates: [{
        componentKey: 'fragPathComp',
        templateId: 'air1:src/cards.ts:20:1#default',
        mode: 'auto',
        slots: ['TxtOk'],
        fragmentSlotName: 'ns:/home/user/secret',
      }],
    })],
  ];

  for (const [label, run] of attempts) {
    assert.throws(run, /绝对路径|拒绝/, `${label} 应拒绝含绝对路径的 templateId/字段`);
  }

  const sel = planOptInConfig({
    templates: [textAir1()],
    gameId: 'clash-royale',
    candidates: [{
      componentKey: 'selPathComp',
      templateId: 'air1:src/cards.ts:20:1#default',
      mode: 'auto',
      slots: [{ name: 'TxtOk', selector: 'ns:/home/user/secret' }],
    }],
  });
  assert.doesNotThrow(() => validateOptInConfig(sel.config));
  assert.equal(JSON.stringify(sel.config).includes('secret'), false, '路径型 selector 不得进入 config');
  assert.ok(sel.report.unmappedSlots.some((u) => u.slotName === 'TxtOk' && u.reasonCode === 'invalid-slot-field'), '路径型 selector 应进 unmappedSlots');
});

test('R3-P2-1: 合法相对 templateSourceId 派生 id 仍可规划并通过权威校验', () => {
  const air1 = textAir1({ templateSourceId: 'src/main.ts:363:10' });
  const { config } = planOptInConfig({
    templates: [air1],
    gameId: 'clash-royale',
    candidates: [{ componentKey: 'legalComp', templateId: 'air1:src/main.ts:363:10#default', mode: 'auto', slots: ['TxtOk'] }],
  });
  assert.doesNotThrow(() => validateOptInConfig(config));
  assert.equal(config.components.legalComp.templateId, 'air1:src/main.ts:363:10#default');
});
