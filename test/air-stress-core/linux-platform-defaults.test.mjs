import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WORKTREE_ROOT } from '../../tools/air-stress-core/paths.mjs';
import {
  DEFAULT_GPU_EXTRA_ARGS,
  DEFAULT_MAIN_ROOT,
  normalizeStressOptions,
  pickStressFontPath,
  pickStressGpuExtraArgs,
  runStress,
} from '../../tools/air-stress-core/run-stress.mjs';

const WINDOWS_FONTS = ['C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/simhei.ttf'];
const LINUX_FONTS = [
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
];

function fakeExists(set) {
  const calls = [];
  const fn = (p) => {
    calls.push(p);
    return set.has(p);
  };
  return { fn, calls };
}

test('pickStressFontPath: STRESS_FONT 环境变量优先于任何候选文件', () => {
  const { fn, calls } = fakeExists(new Set([...WINDOWS_FONTS, ...LINUX_FONTS]));
  assert.equal(pickStressFontPath({ STRESS_FONT: '/custom/MyFont.ttf' }, fn, 'win32'), '/custom/MyFont.ttf');
  assert.equal(pickStressFontPath({ STRESS_FONT: '/custom/MyFont.ttf' }, fn, 'linux'), '/custom/MyFont.ttf');
  assert.equal(calls.length, 0, 'env 命中时不应探测候选路径');
});

test('pickStressFontPath: win32 优先 msyh.ttc，其次 simhei.ttf', () => {
  const both = fakeExists(new Set(WINDOWS_FONTS));
  assert.equal(pickStressFontPath({}, both.fn, 'win32'), 'C:/Windows/Fonts/msyh.ttc');
  assert.deepEqual(both.calls, ['C:/Windows/Fonts/msyh.ttc']);

  const onlySimhei = fakeExists(new Set(['C:/Windows/Fonts/simhei.ttf']));
  assert.equal(pickStressFontPath({}, onlySimhei.fn, 'win32'), 'C:/Windows/Fonts/simhei.ttf');

  const fallbackLinux = fakeExists(new Set(['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf']));
  assert.equal(pickStressFontPath({}, fallbackLinux.fn, 'win32'), '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf');
});

test('pickStressFontPath: linux 跳过 Windows 路径并命中 Noto 候选', () => {
  const linux = fakeExists(new Set([...WINDOWS_FONTS, ...LINUX_FONTS]));
  assert.equal(pickStressFontPath({}, linux.fn, 'linux'), '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc');
  assert.ok(!linux.calls.some((p) => p.includes('C:/Windows')), '非 win32 不应探测 Windows 字体路径');

  const onlyWqy = fakeExists(new Set(['/usr/share/fonts/truetype/wqy/wqy-microhei.ttc']));
  assert.equal(pickStressFontPath({}, onlyWqy.fn, 'linux'), '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc');
});

test('pickStressFontPath: 全部缺失返回 null（不塞假路径），空 STRESS_FONT 视为未设置', () => {
  const none = fakeExists(new Set());
  assert.equal(pickStressFontPath({}, none.fn, 'linux'), null);
  assert.equal(pickStressFontPath({}, none.fn, 'win32'), null);
  assert.equal(pickStressFontPath({ STRESS_FONT: '' }, none.fn, 'linux'), null);
  const linux = fakeExists(new Set(LINUX_FONTS));
  assert.equal(pickStressFontPath({ STRESS_FONT: '' }, linux.fn, 'linux'), LINUX_FONTS[0]);
});

test('pickStressGpuExtraArgs: win32 保持 DEFAULT_GPU_EXTRA_ARGS 原数组，非 win32 使用 swiftshader 参数且不含 d3d11', () => {
  assert.equal(pickStressGpuExtraArgs('win32'), DEFAULT_GPU_EXTRA_ARGS);
  assert.deepEqual(DEFAULT_GPU_EXTRA_ARGS.slice(), ['--use-angle=d3d11', '--ignore-gpu-blocklist']);
  const linux = pickStressGpuExtraArgs('linux');
  assert.deepEqual(linux, ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']);
  assert.ok(!linux.some((a) => a.includes('d3d11')));
  // 返回副本，改动调用方数组不影响后续调用
  linux.push('--mutated');
  assert.deepEqual(pickStressGpuExtraArgs('linux'), ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']);
});

test('DEFAULT_MAIN_ROOT 与 normalizeStressOptions().mainRoot 跨平台口径', () => {
  if (process.platform === 'win32') {
    assert.equal(DEFAULT_MAIN_ROOT, 'D:/Projects2027/lowpoly-game');
  } else {
    assert.equal(DEFAULT_MAIN_ROOT, WORKTREE_ROOT);
  }
  const opts = normalizeStressOptions({ out: path.join(os.tmpdir(), 'm969-opts'), scenarios: 's1-dense-cards' });
  assert.equal(opts.mainRoot, DEFAULT_MAIN_ROOT);
  const custom = normalizeStressOptions({ out: path.join(os.tmpdir(), 'm969-opts'), scenarios: 's1-dense-cards', mainRoot: '/srv/custom-root' });
  assert.equal(custom.mainRoot, '/srv/custom-root');
});

function makeRunFixtures(tmpRoot) {
  const outDir = path.join(tmpRoot, 'out');
  const fixturesRoot = path.join(tmpRoot, 'fixtures');
  const adapterBuildRoot = path.join(outDir, 'adapter-build');
  fs.mkdirSync(path.join(fixturesRoot, 's1-dense-cards'), { recursive: true });
  fs.writeFileSync(path.join(fixturesRoot, 's1-dense-cards', 'index.html'), '<html></html>');
  fs.mkdirSync(path.join(adapterBuildRoot, 's1-dense-cards'), { recursive: true });
  fs.mkdirSync(path.join(adapterBuildRoot, '__engine'), { recursive: true });
  fs.writeFileSync(path.join(adapterBuildRoot, 's1-dense-cards', 'index.html'), '<html></html>');
  fs.writeFileSync(path.join(adapterBuildRoot, 's1-dense-cards', 'scene.json'), '{}');
  fs.writeFileSync(path.join(adapterBuildRoot, '__engine', 'air-adapter.bundle.mjs'), 'export const x = 1;');
  return { outDir, fixturesRoot };
}

test('runStress: chrome.lock 检查与 acquireBrowserSlot 使用同一个 opts.mainRoot（不写死 DEFAULT_MAIN_ROOT）', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm969-mainroot-'));
  try {
    const { outDir, fixturesRoot } = makeRunFixtures(tmpRoot);
    const mainRoot = path.join(tmpRoot, 'custom-main');
    fs.mkdirSync(mainRoot, { recursive: true });

    const slotCalls = [];
    const deps = {
      resolveChrome: () => process.execPath,
      acquireBrowserSlot: async (o) => {
        slotCalls.push(o);
        return { ok: true, slotPath: null, release: async () => ({}) };
      },
      createChromeSession: (o) => ({
        launch: async () => { throw new Error('fake-launch-stop'); },
        close: async () => {},
        options: o,
      }),
    };
    const res = await runStress({ out: outDir, scenarios: 's1-dense-cards', fixturesRoot, mainRoot, skipBuild: true }, deps);
    assert.equal(res.report.ok, false);
    assert.equal(slotCalls.length, 1);
    assert.equal(slotCalls[0].mainRoot, mainRoot);
    assert.equal(slotCalls[0].cwd, mainRoot);
    assert.ok(!slotCalls[0].mainRoot.includes('D:/Projects2027'), 'Linux/自定义 mainRoot 不得回落到 D:/ 字面量');

    // 同一 mainRoot 下放置 chrome.lock 时，前置检查必须命中并阻止 acquireBrowserSlot
    fs.mkdirSync(path.join(mainRoot, '.team'), { recursive: true });
    fs.writeFileSync(path.join(mainRoot, '.team', 'chrome.lock'), 'owner=test');
    const outDir2 = path.join(tmpRoot, 'out2');
    const fixtures2 = { outDir: outDir2, fixturesRoot };
    fs.mkdirSync(path.join(outDir2, 'adapter-build', 's1-dense-cards'), { recursive: true });
    fs.mkdirSync(path.join(outDir2, 'adapter-build', '__engine'), { recursive: true });
    fs.writeFileSync(path.join(outDir2, 'adapter-build', 's1-dense-cards', 'index.html'), '<html></html>');
    fs.writeFileSync(path.join(outDir2, 'adapter-build', 's1-dense-cards', 'scene.json'), '{}');
    fs.writeFileSync(path.join(outDir2, 'adapter-build', '__engine', 'air-adapter.bundle.mjs'), 'export const x = 1;');
    slotCalls.length = 0;
    const res2 = await runStress({ out: fixtures2.outDir, scenarios: 's1-dense-cards', fixturesRoot, mainRoot, skipBuild: true }, deps);
    assert.equal(res2.report.ok, false);
    assert.match(String(res2.report.fatalError), /chrome\.lock/);
    assert.ok(String(res2.report.fatalError).includes(path.join(mainRoot, '.team', 'chrome.lock')));
    assert.equal(slotCalls.length, 0, 'chrome.lock 存在时不得申请槽');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runStress: 主 vsync 轮 GPU extraArgs 按平台选择（win32 原数组 / 非 win32 swiftshader）', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm969-gpu-'));
  try {
    for (const platform of ['win32', 'linux']) {
      const outDir = path.join(tmpRoot, `out-${platform}`);
      const fixturesRoot = path.join(tmpRoot, 'fixtures');
      fs.mkdirSync(path.join(fixturesRoot, 's1-dense-cards'), { recursive: true });
      fs.writeFileSync(path.join(fixturesRoot, 's1-dense-cards', 'index.html'), '<html></html>');
      fs.mkdirSync(path.join(outDir, 'adapter-build', 's1-dense-cards'), { recursive: true });
      fs.mkdirSync(path.join(outDir, 'adapter-build', '__engine'), { recursive: true });
      fs.writeFileSync(path.join(outDir, 'adapter-build', 's1-dense-cards', 'index.html'), '<html></html>');
      fs.writeFileSync(path.join(outDir, 'adapter-build', 's1-dense-cards', 'scene.json'), '{}');
      fs.writeFileSync(path.join(outDir, 'adapter-build', '__engine', 'air-adapter.bundle.mjs'), 'export const x = 1;');
      const sessionOpts = [];
      const deps = {
        platform,
        resolveChrome: () => process.execPath,
        acquireBrowserSlot: async () => ({ ok: true, slotPath: null, release: async () => ({}) }),
        createChromeSession: (o) => {
          sessionOpts.push(o);
          return { launch: async () => { throw new Error('fake-launch-stop'); }, close: async () => {} };
        },
      };
      const res = await runStress({ out: outDir, scenarios: 's1-dense-cards', fixturesRoot, mainRoot: path.join(tmpRoot, 'main-root'), skipBuild: true }, deps);
      assert.equal(res.report.ok, false);
      assert.equal(sessionOpts.length, 1);
      if (platform === 'win32') {
        assert.equal(sessionOpts[0].extraArgs, DEFAULT_GPU_EXTRA_ARGS);
      } else {
        assert.deepEqual(sessionOpts[0].extraArgs, ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']);
        assert.ok(!sessionOpts[0].extraArgs.some((a) => a.includes('d3d11')));
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
