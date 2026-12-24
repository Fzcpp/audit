import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getString } from '../../src/ir/container.mjs';
import { applySlotOps, mergeDirtyRanges } from '../../src/ir/slots.mjs';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'ir-loader');

test('src/ir-loader sources have zero node: imports, zero TextEncoder/TextDecoder, zero eval/new Function, zero process/Buffer', () => {
  const files = readdirSync(SRC_DIR).filter((name) => name.endsWith('.mjs')).sort();
  assert.ok(files.includes('format.mjs'));
  assert.ok(files.includes('build-sections.mjs'));
  assert.ok(files.includes('load-template.mjs'));

  const nodeBuiltins = /(?:from\s*|import\s*\(\s*)['"](?:node:[a-z_/]+|fs|path|os|crypto|child_process|vm|util|buffer|stream|url)['"]/;
  for (const file of files) {
    const source = readFileSync(path.join(SRC_DIR, file), 'utf8');
    assert.equal(nodeBuiltins.test(source), false, `${file} must not import Node built-in modules`);
    assert.equal(source.includes('TextEncoder'), false, `${file} must not reference TextEncoder`);
    assert.equal(source.includes('TextDecoder'), false, `${file} must not reference TextDecoder`);
    assert.equal(source.includes('eval('), false, `${file} must not contain eval(`);
    assert.equal(source.includes('new Function'), false, `${file} must not contain new Function`);
    assert.equal(/\bprocess\b/.test(source), false, `${file} must not reference process global`);
    assert.equal(/\bBuffer\b/.test(source), false, `${file} must not reference Node Buffer global`);
    assert.equal(source.includes('JSON.parse'), false, `${file} IR loading must not rely on JSON.parse`);
  }
});

test('works in simulated wx JSVM without TextEncoder/TextDecoder (UTF-16 pool, long strings, emoji, state ops)', async () => {
  const savedTextEncoder = globalThis.TextEncoder;
  const savedTextDecoder = globalThis.TextDecoder;
  try {
    // @ts-ignore 测试刻意模拟 wx 真机缺失原生文本编码器环境
    globalThis.TextEncoder = undefined;
    // @ts-ignore 测试刻意模拟 wx 真机缺失原生文本编码器环境
    globalThis.TextDecoder = undefined;
    assert.equal(typeof globalThis.TextEncoder, 'undefined');
    assert.equal(typeof globalThis.TextDecoder, 'undefined');

    const modUrl = pathToFileURL(path.join(SRC_DIR, 'index.mjs')).href + `?wx-jsvm-sim=${Date.now()}`;
    const mod = await import(modUrl);

    const bigString = '汉字🐑abc0123'.repeat(9000); // 约 99000 UTF-16 码元，远超 8192 分块长度
    const bytes = mod.buildTemplatePackage({
      strings: ['首串', bigString],
      templates: [{
        templateKey: 'wx-card',
        templateSourceId: 'wx/包/页面.ts:12:3',
        nodeCount: 3,
        defaultBytes: { f32: [1.5, 2.5, 3.5], u32: [10, 20] },
        slots: [
          { name: '标题😀', type: 'text', targetType: 'u32', byteOffset: 0, intrinsicWidthIsolation: true, min: 0, max: 99 },
        ],
        states: [{ stateId: 1, patches: [[0, 'f32', 7.25], [4, 'f32', -2.5]] }],
      }],
    });

    assert.equal(mod.validatePackage(bytes).valid, true);
    const tpl = mod.openTemplatePackage(bytes, { templateIndex: 0 });
    assert.equal(tpl.slots[0].name, '标题😀');
    assert.equal(tpl.templateSourceId, 'wx/包/页面.ts:12:3');
    assert.equal(tpl.templateKeyU32 > 0, true);

    assert.equal(getString(tpl.stringPool, 0), '首串');
    assert.equal(getString(tpl.stringPool, 1), bigString);
    assert.equal(getString(tpl.stringPool, 2), '标题😀');
    assert.equal(getString(tpl.stringPool, 3), 'wx/包/页面.ts:12:3');

    const f32 = new Float32Array(tpl.defaultBytes.f32);
    const dirty = [];
    applySlotOps({ f32 }, mod.materializeStateOps(tpl.states[0]), dirty);
    assert.deepEqual(Array.from(f32), [7.25, -2.5, 3.5]);
    assert.deepEqual(mergeDirtyRanges(dirty), [{ start: 0, end: 8 }]);
  } finally {
    globalThis.TextEncoder = savedTextEncoder;
    globalThis.TextDecoder = savedTextDecoder;
  }
});
