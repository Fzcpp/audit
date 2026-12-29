// 定向测试：按 PR 改动路径映射到对应 test/ 子目录，单进程（--test-concurrency=1）执行。
//
// 映射规则（与仓库目录同名对应 + 内核/ crate 的显式规则，无额外配置表）：
// - src/<name>/**、tools/<name>/**  ->  test/<name>/*.test.mjs
// - test/<name>/**                  ->  test/<name>/*.test.mjs
// - crates/audit-font-shaper/** 与 crates/audit-font-metrics/**
//                                   ->  test/air-font/*.test.mjs（canonical air-font 绑定测试；
//                                      旧 src/font-shaper-rs/ 已删除，不再引用）
// - crates/audit-layout-kernel/**   ->  test/kernel/*.test.mjs + test/air-layout/*.test.mjs
//                                      （真实布局/会话测试；旧顶层 kernel/session.mjs 已删除，
//                                      test/kernel 为现行纯 Node v2 ABI 测试集）
// - crates/audit-style-kernel/**    ->  test/air-style-kernel/*.test.mjs
// - crates/audit-render-plan-kernel/** -> test/air-render-plan-kernel/*.test.mjs
// - crates/audit-core/**            ->  test/air-kernel-core/*.test.mjs + test/air-core-gate/*.test.mjs
//                                      + test/air-style-kernel/*.test.mjs + test/air-render-plan-kernel/*.test.mjs
//                                      （统一核心聚合 layout/style/render/font 命名空间，须连带三域测试）
// - 其余 crates/**                  ->  test/kernel/*.test.mjs + test/air-layout/*.test.mjs
//                                      （不走 smoke 兜底，确保 Rust 内核改动有实质测试覆盖）
// - 无映射（找不到同名 test 子目录或子目录无测试文件）-> 跑仓库 smoke 测试兜底。
//
// resolveDirectedTests 是纯函数（只需 testRoot 指向真实 test/ 目录，单测以临时目录或仓库目录调用）；
// CLI 入口只负责文件清单取数与子进程执行，并原样透传子进程退出码（定向测试失败即本脚本非零退出）。

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const hereDir = dirname(fileURLToPath(import.meta.url)); // tools/pr-gate
const auditRoot = resolve(hereDir, '..', '..'); // audit 根（内层仓仓库根；外层仓为 audit/）

const stripAuditPrefix = (p) => {
  const normalized = String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/{2,}/g, '/').trim();
  // 外层仓调用时文件清单可能带 audit/ 前缀；内层仓根相对路径不带。两种形态统一归一化。
  return normalized.startsWith('audit/') ? normalized.slice('audit/'.length) : normalized;
};

const listTestFiles = (dir) => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /\.test\.mjs$/.test(name))
    .map((name) => join(dir, name))
    .filter((full) => { try { return statSync(full).isFile(); } catch { return false; } })
    .sort();
};

// 纯函数：由改动文件清单解析定向测试集。
// 返回 { testFiles, mapped, unmapped, fallback }：
// - mapped: 命中映射的 test 子目录名（排序去重）
// - unmapped: 未命中映射的改动路径（原样保留在归一化后的仓库根相对形式）
// - fallback: 无任何映射时为 true，testFiles 改用仓库 smoke 兜底
export const resolveDirectedTests = ({ changedFiles = [], testRoot } = {}) => {
  const root = testRoot ?? join(auditRoot, 'test');
  const mapped = new Set();
  const unmapped = [];
  for (const raw of changedFiles) {
    const file = stripAuditPrefix(raw);
    if (!file) continue;
    const segments = file.split('/');
    const [head, second] = segments;
    let candidateNames = null;
    if ((head === 'src' || head === 'tools' || head === 'test') && second) {
      candidateNames = [second];
    } else if (head === 'crates' && second === 'audit-font-shaper') {
      candidateNames = ['air-font'];
    } else if (head === 'crates' && second === 'audit-font-metrics') {
      candidateNames = ['air-font'];
    } else if (head === 'crates' && second === 'audit-style-kernel') {
      candidateNames = ['air-style-kernel'];
    } else if (head === 'crates' && second === 'audit-render-plan-kernel') {
      candidateNames = ['air-render-plan-kernel'];
    } else if (head === 'crates' && second === 'audit-core') {
      // 统一核心聚合 layout/style/render/font 四命名空间：自身门（air-kernel-core +
      // air-core-gate）之外连带 style/render 两域测试（M150）。
      candidateNames = ['air-kernel-core', 'air-core-gate', 'air-style-kernel', 'air-render-plan-kernel'];
    } else if (head === 'crates') {
      candidateNames = ['kernel', 'air-layout'];
    }
    if (!candidateNames) {
      unmapped.push(file);
      continue;
    }
    let hit = false;
    for (const moduleName of candidateNames) {
      const dir = join(root, moduleName);
      if (existsSync(dir) && listTestFiles(dir).length > 0) {
        mapped.add(moduleName);
        hit = true;
      }
    }
    if (!hit) {
      unmapped.push(file);
    }
  }
  const mappedList = [...mapped].sort();
  const mappedFiles = mappedList.flatMap((name) => listTestFiles(join(root, name)));
  const fallback = mappedFiles.length === 0;
  const smoke = join(root, 'smoke.test.mjs');
  const testFiles = fallback ? (existsSync(smoke) ? [smoke] : []) : mappedFiles;
  return { testFiles, mapped: mappedList, unmapped, fallback };
};

const optionValue = (argv, name) => {
  const idx = argv.indexOf(name);
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : null;
};

export const readChangedFiles = (argv = []) => {
  const filesFile = optionValue(argv, '--files-file');
  if (filesFile) return readFileSync(filesFile, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const filesArg = optionValue(argv, '--files');
  if (filesArg) return filesArg.split(',').map((s) => s.trim()).filter(Boolean);
  if (process.env.PR_CHANGED_FILES) return process.env.PR_CHANGED_FILES.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  return [];
};

const main = () => {
  const changedFiles = readChangedFiles(process.argv.slice(2));
  const resolved = resolveDirectedTests({ changedFiles });
  console.log('[pr-gate] directed-tests');
  console.log(`[pr-gate] changedFiles=${changedFiles.length} mapped=${resolved.mapped.join(',') || '(none)'} fallback=${resolved.fallback}`);
  if (resolved.unmapped.length) console.log(`[pr-gate] unmapped=${resolved.unmapped.join(',')}`);
  console.log(`[pr-gate] testFiles=${resolved.testFiles.length}`);
  for (const f of resolved.testFiles) console.log(`[pr-gate]   ${f}`);
  if (!resolved.testFiles.length) {
    console.log('[pr-gate] FAIL：定向测试集为空（无映射且无 smoke 兜底），拒绝假绿');
    process.exitCode = 1;
    return;
  }
  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...resolved.testFiles], { stdio: 'inherit' });
  const code = typeof result.status === 'number' ? result.status : 1;
  console.log(`[pr-gate] child exit code=${code}`);
  process.exitCode = code;
};

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) main();
