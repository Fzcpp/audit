// M296 M3 L4 验收表生成/校验 CLI（Node 侧；探针与矩阵纯函数见同目录
// l4-probe.mjs / device-matrix.mjs）。
//
// 用法：
//   node tools/m3/check-l4.mjs template [--devices a,b] [--wechat 8.0.28] [--sdk 3.4.9] [--out <file>]
//     生成空验收表（7 项全 pending/unverified，永不预填结论）。
//     不给 --out 时写 stdout。
//   node tools/m3/check-l4.mjs validate <验收表.json> [--probe-log <日志文件>]
//     校验结构（validateL4DeviceMatrix）；给出 --probe-log 时额外核对日志行
//     覆盖矩阵中已回填 verified 格对应的探针节（缺行即 fail-closed）。
// 退出码：0 = 成功；1 = 校验不过；2 = 参数错误。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  L4_PROBE_LOG_PREFIX,
  runL4Probe,
} from './l4-probe.mjs';
import {
  buildL4DeviceMatrix,
  summarizeL4DeviceMatrix,
  validateL4DeviceMatrix,
} from './device-matrix.mjs';

export const CHECK_L4_SCHEMA_VERSION = 'audit-wx-l4-check/1';

function fail(code, message) {
  const err = new Error(message);
  err.exitCode = code;
  return err;
}

/** 解析 `--devices a,b --sdk x --out f` 形态参数（供单测与 CLI 共用）。
 *  允许的 flag：--devices/--wechat/--sdk/--out/--probe-log（值以逗号分隔多值）。 */
export function parseCheckL4Args(argv) {
  if (!Array.isArray(argv)) throw fail(2, 'argv 必须是字符串数组');
  const out = { command: null, devices: undefined, wechatVersions: undefined, sdkVersions: undefined, out: undefined, probeLog: undefined, file: undefined };
  const valueFlags = new Map([
    ['--devices', 'devices'],
    ['--wechat', 'wechatVersions'],
    ['--sdk', 'sdkVersions'],
    ['--out', 'out'],
    ['--probe-log', 'probeLog'],
  ]);
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (typeof arg !== 'string') throw fail(2, `CLI 参数必须是字符串：${String(arg)}`);
    if (arg === 'template' || arg === 'validate') {
      if (out.command) throw fail(2, '子命令重复指定（template / validate 二选一）');
      out.command = arg;
      i += 1;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      const key = valueFlags.get(flag);
      if (!key) throw fail(2, `未知参数：${flag}（支持 --devices/--wechat/--sdk/--out/--probe-log）`);
      if (out[key] !== undefined) throw fail(2, `参数 ${flag} 重复指定`);
      let value;
      if (eq >= 0) {
        value = arg.slice(eq + 1);
      } else {
        value = argv[i + 1];
        i += 1;
      }
      if (typeof value !== 'string' || value.length === 0 || (value.startsWith('--') && value !== '--')) {
        throw fail(2, `参数 ${flag} 缺少有效取值`);
      }
      if (key === 'devices' || key === 'wechatVersions' || key === 'sdkVersions') {
        out[key] = value.split(',').map((s) => s.trim()).filter(Boolean);
        if (out[key].length === 0) throw fail(2, `参数 ${flag} 取值为空`);
      } else {
        out[key] = value;
      }
      i += 1;
      continue;
    }
    // 非 flag 位置参数：validate 的验收表文件路径。
    if (out.file) throw fail(2, `多余的位置参数：${arg}`);
    out.file = arg;
    i += 1;
  }
  // template 子命令不接受位置参数与 --probe-log（迟绑定在解析后统一拒绝，
  // 避免 `template x --probe-log y` 被静默接受）。
  if (out.command === 'template' && out.file) throw fail(2, `template 子命令不接受位置参数：${out.file}`);
  if (out.command === 'template' && out.probeLog !== undefined) throw fail(2, 'template 子命令不接受 --probe-log');
  return out;
}

/** 把一轮探针日志行与已回填格的探针节做覆盖核对：
 *  verdict=pass 或 status=verified 的每格 probeSection 必须在日志中
 *  出现至少一行 `probe=<section> status=ok`（两者任一回填均须留痕）。 */
export function checkProbeLogCoverage(matrix, logLines) {
  const missing = [];
  const okSections = new Set();
  for (const line of Array.isArray(logLines) ? logLines : []) {
    const m = new RegExp(`${L4_PROBE_LOG_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+probe=(\\S+)\\s+status=ok`).exec(String(line));
    if (m) okSections.add(m[1]);
  }
  const cells = isPlainObjectMatrixCells(matrix);
  for (const cell of cells) {
    if (!cell || typeof cell !== 'object' || Array.isArray(cell)) continue;
    if ((cell.status === 'verified' || cell.verdict === 'pass') && !okSections.has(cell.probeSection)) {
      missing.push(`${cell.checkId}@${cell.device}/${cell.wechatVersion}/${cell.sdkVersion} 需要 probe=${cell.probeSection} status=ok 日志行，日志中未找到`);
    }
  }
  return { ok: missing.length === 0, missing };
}

function isPlainObjectMatrixCells(matrix) {
  return matrix && Array.isArray(matrix.cells) ? matrix.cells : [];
}

/** 生成验收表对象（纯函数；CLI 落盘只是序列化）。 */
export function buildAcceptanceSheet(input = {}) {
  return buildL4DeviceMatrix(input);
}

/** 校验验收表对象（可选探针日志交叉核对）。纯函数，不读文件。 */
export function validateAcceptanceSheet(matrix, logLines) {
  const base = validateL4DeviceMatrix(matrix);
  if (!base.ok || !Array.isArray(logLines)) return { ...base, coverage: null };
  const coverage = checkProbeLogCoverage(matrix, logLines);
  return { ok: coverage.ok, errors: coverage.ok ? [] : coverage.missing, coverage };
}

function isInvokedAsMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const invokedPath = path.resolve(process.argv[1]);
  if (invokedPath === selfPath) return true;
  try {
    return fs.realpathSync(invokedPath) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
}

if (isInvokedAsMainModule()) {
  let args;
  try {
    args = parseCheckL4Args(process.argv.slice(2));
    if (!args.command) throw fail(2, '缺少子命令：template | validate');
  } catch (err) {
    process.stderr.write(`[audit-wx-l4-check] 参数错误：${err.message}\n`);
    process.exitCode = err.exitCode || 2;
  }
  if (args && args.command === 'template') {
    try {
      const sheet = buildAcceptanceSheet({
        devices: args.devices,
        wechatVersions: args.wechatVersions,
        sdkVersions: args.sdkVersions,
      });
      const text = `${JSON.stringify(sheet, null, 2)}\n`;
      if (args.out) {
        const outPath = path.resolve(args.out);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, text, 'utf8');
        const s = summarizeL4DeviceMatrix(sheet);
        process.stdout.write(`L4 acceptance sheet written: ${outPath}\n`);
        process.stdout.write(`combos=${s.cells} verified=${s.verified} failed=${s.failed} pending=${s.pending} overall=${s.overallVerdict}\n`);
      } else {
        process.stdout.write(text);
      }
    } catch (e) {
      // 参数层错误（重复维度等）归 exit 2：stderr 提示 + 退出码 2，绝不抛栈。
      process.stderr.write(`[audit-wx-l4-check] 参数错误：${e.message}\n`);
      process.exitCode = 2;
    }
  } else if (args && args.command === 'validate') {
    if (!args.file) {
      process.stderr.write('[audit-wx-l4-check] validate 缺少验收表文件路径\n');
      process.exitCode = 2;
    } else {
      // parsed 标志独立于 matrix 真值：null/false/0/"" 等合法 JSON 的非对象
      // 值也必须进入 validateAcceptanceSheet 并被判 INVALID（fail-closed）。
      let matrix;
      let parsed = false;
      try {
        matrix = JSON.parse(fs.readFileSync(path.resolve(args.file), 'utf8'));
        parsed = true;
      } catch (e) {
        process.stderr.write(`[audit-wx-l4-check] 读取验收表失败：${e.message}\n`);
        process.exitCode = 1;
      }
      if (parsed) {
        let logLines = null;
        if (args.probeLog) {
          try {
            logLines = fs.readFileSync(path.resolve(args.probeLog), 'utf8').split(/\r?\n/);
          } catch (e) {
            process.stderr.write(`[audit-wx-l4-check] 读取探针日志失败：${e.message}\n`);
            process.exitCode = 1;
          }
        }
        if (process.exitCode !== 1) {
          const result = validateAcceptanceSheet(matrix, logLines);
          if (!result.ok) {
            for (const e of result.errors) process.stderr.write(`[audit-wx-l4-check] INVALID: ${e}\n`);
            process.exitCode = 1;
          } else {
            const s = summarizeL4DeviceMatrix(matrix);
            process.stdout.write(`L4 acceptance sheet valid: combos=${s.cells} verified=${s.verified} failed=${s.failed} pending=${s.pending} overall=${s.overallVerdict}\n`);
          }
        }
      }
    }
  }
}

// 导出 runL4Probe 便于单测从 CLI 模块统一导入（透传自 l4-probe）。
export { runL4Probe };
