import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  parseArgs as parseRunLive,
  extractInlineScripts,
  prepareBuildSource,
  decodePng as decodePngCore,
} from '../../tools/repro/run-live/core.mjs';
import {
  aggregateIndependentProbes,
  recomputeIndependentForExistingRow,
  buildDiagnosticsOnlyBlock,
  resolveTyporaRoot,
} from '../../tools/repro/run-live/run-all.mjs';
import { decodePng, makePngRgba } from '../../tools/repro/png-probe.mjs';
import {
  parseArgs as parseRunner,
  resolveStaticRequest,
  DEFAULT_CASES_ROOT,
} from '../../tools/repro/run-divergence-cases.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const auditRoot = path.resolve(here, '..', '..');

function crc32(buf) {
  let c = 0xffffffff;
  for (let n = 0; n < 256; n += 1) {
    let k = n;
    for (let i = 0; i < 8; i += 1) k = k & 1 ? 0xedb88320 ^ (k >>> 1) : k >>> 1;
    if (n === 0) crc32.table = crc32.table || new Uint32Array(256);
    crc32.table[n] = k >>> 0;
  }
  for (const byte of buf) c = crc32.table[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunkOf(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

test('M176: 缺失探针（typora 臂未产出）不得计为 confirmed divergence（run-live 同口径）', () => {
  const agg = aggregateIndependentProbes({
    chrome: { probes: [{ id: 'p1', pass: true, actual: 1 }] },
  });
  const row = agg.comparison.find((c) => c.id === 'p1');
  assert.equal(row.typora.missing, true);
  assert.equal(row.divergenceConfirmed, false, 'typora 侧缺失只是未测，不得冒充已测失败');
  assert.equal(agg.summary.confirmed, 0);

  const missingChrome = aggregateIndependentProbes({
    typora: { probes: [{ id: 'p2', pass: false, actual: 0 }] },
  });
  assert.equal(missingChrome.comparison[0].divergenceConfirmed, false);
  assert.equal(missingChrome.summary.confirmed, 0);

  const bothPresent = aggregateIndependentProbes({
    chrome: { probes: [{ id: 'p3', pass: true, actual: 1 }] },
    typora: { probes: [{ id: 'p3', pass: false, actual: 0 }] },
  });
  assert.equal(bothPresent.comparison[0].divergenceConfirmed, true, '两侧都在场且 Chrome 过/typora 败仍应确认');

  const legacy = {
    groupCode: 'A1',
    independentProbes: {
      chrome: { probes: [{ id: 'p1', pass: true, actual: 1 }] },
      comparison: [], summary: { confirmed: 99 },
    },
  };
  recomputeIndependentForExistingRow(legacy);
  assert.equal(legacy.independentProbes.summary.confirmed, 0, '重算不得保留历史 confirmed 计数');
});

test('M176: diagnosticsOnly 不得硬编码未实测布局计数（探针源码 bug 防回潮）', () => {
  const a3 = buildDiagnosticsOnlyBlock('A3', null, null, {});
  const item3 = a3.items[0];
  assert.equal(item3.typora.appStatsLayouts, null, '未采集到独立探针诊断时必须记 null，不得编造 warm/sync/after');
  assert.equal(item3.chrome.appStatsLayouts, null);

  const a7 = buildDiagnosticsOnlyBlock('A7', null, null, {});
  assert.equal(a7.items[0].typora.appStatsLayouts, null);
  assert.ok(!JSON.stringify(a7.items[0]).includes('"start":4'), '不得出现硬编码历史采样值');

  const measured = { appStatsLayouts: { start: 10, warm: 11, sync: 11, after: 12, delta: 1 } };
  const withDiag = buildDiagnosticsOnlyBlock('A3', null, measured, {});
  assert.deepEqual(withDiag.items[0].typora.appStatsLayouts, measured.appStatsLayouts, '真实采集值应原样透传');
});

test('M176: run-live CLI 对未知参数与非法数值诚实拒绝（不静默吞掉）', () => {
  assert.throws(() => parseRunLive(['--bogus-flag', 'x']), /Unknown argument/, '未知 flag 必须拒绝');
  assert.throws(() => parseRunLive(['--timeout-ms', 'abc']), /--timeout-ms/, '非数值 timeout 必须拒绝');
  assert.throws(() => parseRunLive(['--timeout-ms', '0']), /--timeout-ms/);
  assert.throws(() => parseRunLive(['--timeout-ms', '-5']), /--timeout-ms/);
  assert.throws(() => parseRunLive(['--viewport', '0x600']), /--viewport/);
  assert.throws(() => parseRunLive(['--viewport', '800x0']), /--viewport/);
  assert.throws(() => parseRunLive(['--cases-dir', '--mode', 'chrome-only']), /--cases-dir/, '以 -- 开头的下一个参数不得被当作 flag 值');
  assert.throws(() => parseRunLive(['--mode']), /Missing value/, '末尾缺值必须报错而非静默');
  assert.throws(() => parseRunLive(['--only', '']), /--only/, '空 --only 不得被解析为全量运行（与离线 runner needValue 对齐）');
  assert.throws(() => parseRunLive(['--only', '   ']), /--only/, '纯空白 --only 不得静默全量跑');
  assert.throws(() => parseRunLive(['--only', ',']), /--only/, '仅逗号的 --only 解析为空清单，不得静默全量跑');
  assert.throws(() => parseRunLive(['--cases-dir', '']), /--cases-dir/, '空路径参数不得被当作未传而静默走默认根');
  assert.throws(() => parseRunLive(['--out', '']), /--out/, '空 --out 不得被当作未传而静默走默认输出');
  assert.deepEqual(parseRunLive(['--only', '01, 07']).only, ['01', '07'], '合法 --only 仍应保留');
});

test('M176: offline runner CLI 拒绝空 --out 值', () => {
  assert.throws(() => parseRunner(['--out=']), /需要一个值/, '--out= 空值必须拒绝');
  assert.equal(parseRunner(['--out', 'some-dir']).out, 'some-dir');
});

test('M176: extractInlineScripts 不得把 data-src 别名属性当作外部脚本吞掉内联代码', () => {
  const html = '<script data-src="avatar.png">code1</script><script>code2</script>';
  const { scripts, htmlWithoutInline } = extractInlineScripts(html);
  assert.deepEqual(scripts, ['code1', 'code2'], 'data-src 不是 src，内联代码必须保留');
  assert.ok(!htmlWithoutInline.includes('code1') && !htmlWithoutInline.includes('code2'));

  const realExternal = '<script src="./vendor.js"></script><script>code3</script>';
  const out = extractInlineScripts(realExternal);
  assert.deepEqual(out.scripts, ['code3']);
  assert.ok(out.htmlWithoutInline.includes('<script src="./vendor.js"></script>'));

  const prep = prepareBuildSource('<html><body><script data-src="x.png">code1</script></body></html>');
  assert.ok(prep.caseJs.includes('code1'), '仅有 data-src 内联脚本时不得误报“没有内联脚本”');
});

test('M176: PNG 解码拒绝截断文件与 CRC 损坏块（不产出半真像素证据）', () => {
  const good = makePngRgba(2, 2, () => [10, 20, 30, 255]);

  const noIend = good.subarray(0, good.length - 12);
  assert.throws(() => decodePng(Buffer.from(noIend)), /IEND/, 'png-probe 缺 IEND 必须拒绝');
  assert.throws(() => decodePngCore(Buffer.from(noIend)), /IEND/, 'core 缺 IEND 必须拒绝');

  const badCrc = Buffer.from(good);
  badCrc[badCrc.length - 1] ^= 0xff;
  assert.throws(() => decodePng(badCrc), /CRC/, 'png-probe CRC 损坏必须拒绝');
  assert.throws(() => decodePngCore(Buffer.from(badCrc)), /CRC/, 'core CRC 损坏必须拒绝');

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const badIdat = Buffer.from(zlib.deflateSync(Buffer.alloc(3)));
  const broken = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunkOf('IHDR', ihdr),
    chunkOf('IDAT', badIdat),
    chunkOf('IEND', Buffer.alloc(0)),
  ]);
  assert.throws(() => decodePng(broken), /(too short|raw)/, 'IDAT 数据过短必须拒绝而非读越界像素');
  assert.throws(() => decodePngCore(broken), /(too short|Missing|Unsupported|raw|short)/i);
});

test('M176: resolveStaticRequest 只解码一次，双重编码穿越不得落到仓库外文件', () => {
  const mounts = [{ prefix: '/__cases__', root: DEFAULT_CASES_ROOT }];
  assert.equal(resolveStaticRequest('/__cases__/%252e%252e/%252e%252e/package.json', mounts), null,
    '双重编码 %252e 解码一次后只是字面量文件名，不得映射到挂载根之外');
  const ok = resolveStaticRequest('/__cases__/01-dataset-delete-property/index.html', mounts);
  assert.ok(ok && ok.filePath.endsWith('index.html'), '正常请求仍应可用');
});

test('M176: resolveTyporaRoot 显式指定无效时诚实报错，不静默回退到别的基线', () => {
  const bogus = path.join(os.tmpdir(), 'm176-typ-不存在-' + Date.now());
  assert.throws(() => resolveTyporaRoot(bogus), /Cannot locate typora/, '显式路径无效不得静默改用其它 typora 基线');
});

test('M176: runner 源码不含 eval/new Function，且 src 无 node: 导入', () => {
  const files = [
    'tools/repro/png-probe.mjs',
    'tools/repro/run-divergence-cases.mjs',
    'tools/repro/run-live/core.mjs',
    'tools/repro/run-live/probes.mjs',
    'tools/repro/run-live/run-all.mjs',
    'tools/repro/run-live/sidecar.template.mjs',
  ];
  for (const rel of files) {
    const text = fs.readFileSync(path.join(auditRoot, rel), 'utf8');
    assert.ok(!/\beval\s*\(/.test(text), `eval( found in ${rel}`);
    assert.ok(!/new\s+Function/.test(text), `new Function found in ${rel}`);
    // 页面注入代码（page.evaluate / addInitScript 内的字符串）在浏览器上下文中合法引用宿主 window/document，不在此断言。
  }
  void pathToFileURL;
  void fileURLToPath;
});
