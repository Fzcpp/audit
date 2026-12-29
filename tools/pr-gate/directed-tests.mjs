// 定向测试：按 PR 改动路径映射到对应 test/ 子目录，单进程（--test-concurrency=1）执行。
//
// 映射规则：
// - src/<name>/**、tools/<name>/**  ->  test/<name>/*.test.mjs
// - test/<name>/**                  ->  test/<name>/*.test.mjs
// - crates/<crate>/**               ->  CRATE_TEST_MAP 显式表：Node 测试目录 + 该 crate 的
//                                      cargo test 命令（M217 补全全部 crate 的逐项映射，取代旧
//                                      「其余 crates/** 一律 kernel + air-layout」兜底）。
//                                      未登记的 crate 直接抛错并在 CLI 非零退出（unknown crate
//                                      不静默走 smoke 兜底，防止新 crate 改动假绿）。
// - 其余无映射路径（根文档、docs/**、未知 src/tools 模块、退役 kernel/** 等）
//                                  ->  记入 unmapped；全部无映射时跑仓库 smoke 测试兜底。
//
// cargo test 命令只建模不默认执行（CI directed-tests job 不安装 Rust 工具链，Node 定向集是主门）；
// 传 --cargo 时先按 CRATE_TEST_MAP 对改动 crate 逐个执行 cargo test，再跑 Node 测试，透传真实退出码。
//
// resolveDirectedTests / resolveCargoTests 是纯函数（只需 testRoot 指向真实 test/ 目录，单测以
// 临时目录或仓库目录调用）；CLI 入口只负责文件清单取数与子进程执行，并原样透传子进程退出码。

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const hereDir = dirname(fileURLToPath(import.meta.url)); // tools/pr-gate
const auditRoot = resolve(hereDir, '..', '..'); // audit 根（内层仓仓库根；外层仓为 audit/）

// 显式 crate -> 定向测试映射（M217 枚举 crates/ 下全部 crate 后逐项登记，不再用通配兜底）。
// testDirs 必须指向仓库真实存在且含 *.test.mjs 的 test/ 子目录；cargoTestArgs 是 `cargo` 之后的参数
// （--locked 对齐 Cargo.lock 入库纪律；零外部依赖 crate 带 --offline，与既有 kernel-gate 口径一致）。
// 新增 crate 必须同步登记本表，否则改动该 crate 的 PR 会被 resolveDirectedTests 直接拒绝（fail-closed）。
export const CRATE_TEST_MAP = Object.freeze({
  'audit-anim-kernel': Object.freeze({
    testDirs: Object.freeze(['air-anim-kernel']),
    cargoTestArgs: Object.freeze(['test', '--offline', '--locked', '--manifest-path', 'crates/audit-anim-kernel/Cargo.toml']),
  }),
  'audit-arena': Object.freeze({
    // 无独立 test/air-arena：覆盖所有 staging 消费方 + core Arena 参考模型测试。
    testDirs: Object.freeze(['air-font', 'air-kernel-core', 'air-layout', 'air-render-plan-kernel', 'air-style-kernel', 'kernel']),
    cargoTestArgs: Object.freeze(['test', '--offline', '--locked', '--manifest-path', 'crates/audit-arena/Cargo.toml']),
  }),
  'audit-core': Object.freeze({
    // 统一核心聚合 layout/style/render/font 四命名空间：自身门（air-kernel-core +
    // air-core-gate）之外连带 style/render 两域测试（M150）；dist-v2/** 同属本 crate，一并覆盖。
    testDirs: Object.freeze(['air-core-gate', 'air-kernel-core', 'air-render-plan-kernel', 'air-style-kernel']),
    cargoTestArgs: Object.freeze(['test', '--offline', '--locked', '--manifest-path', 'crates/audit-core/Cargo.toml']),
  }),
  'audit-font-metrics': Object.freeze({
    testDirs: Object.freeze(['air-font']),
    cargoTestArgs: Object.freeze(['test', '--offline', '--locked', '--manifest-path', 'crates/audit-font-metrics/Cargo.toml']),
  }),
  'audit-font-shaper': Object.freeze({
    // ttf-parser 为 registry 依赖，不加 --offline（与 kernel-gate 只带 --locked 的口径一致）。
    testDirs: Object.freeze(['air-font']),
    cargoTestArgs: Object.freeze(['test', '--locked', '--manifest-path', 'crates/audit-font-shaper/Cargo.toml']),
  }),
  'audit-hit-kernel': Object.freeze({
    testDirs: Object.freeze(['air-hit-kernel']),
    cargoTestArgs: Object.freeze(['test', '--offline', '--locked', '--manifest-path', 'crates/audit-hit-kernel/Cargo.toml']),
  }),
  'audit-layout-kernel': Object.freeze({
    testDirs: Object.freeze(['kernel', 'air-layout']),
    cargoTestArgs: Object.freeze(['test', '--locked', '--manifest-path', 'crates/audit-layout-kernel/Cargo.toml']),
  }),
  'audit-render-plan-kernel': Object.freeze({
    testDirs: Object.freeze(['air-render-plan-kernel']),
    cargoTestArgs: Object.freeze(['test', '--offline', '--locked', '--manifest-path', 'crates/audit-render-plan-kernel/Cargo.toml']),
  }),
  'audit-style-kernel': Object.freeze({
    testDirs: Object.freeze(['air-style-kernel']),
    cargoTestArgs: Object.freeze(['test', '--offline', '--locked', '--manifest-path', 'crates/audit-style-kernel/Cargo.toml']),
  }),
  'audit-svg-kernel': Object.freeze({
    testDirs: Object.freeze(['air-svg-kernel']),
    cargoTestArgs: Object.freeze(['test', '--offline', '--locked', '--manifest-path', 'crates/audit-svg-kernel/Cargo.toml']),
  }),
  'audit-ust1': Object.freeze({
    testDirs: Object.freeze(['air-ust1']),
    cargoTestArgs: Object.freeze(['test', '--offline', '--locked', '--manifest-path', 'crates/audit-ust1/Cargo.toml']),
  }),
});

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

const unknownCrateMessage = (names) =>
  `unknown crate(s) without directed-test mapping: ${[...names].sort().join(', ')}`
  + '（请在 tools/pr-gate/directed-tests.mjs 的 CRATE_TEST_MAP 中登记 testDirs 与 cargoTestArgs）';

const cargoTestsForCrates = (crateNames) =>
  [...crateNames].sort().map((crate) => {
    const args = [...CRATE_TEST_MAP[crate].cargoTestArgs];
    return { crate, args, command: ['cargo', ...args].join(' ') };
  });

// 纯函数：由改动文件清单解析改动到的 crates（去重排序），并对未登记 crate 抛错（fail-closed）。
export const resolveCargoTests = ({ changedFiles = [] } = {}) => {
  const crates = new Set();
  const unknown = new Set();
  for (const raw of changedFiles) {
    const file = stripAuditPrefix(raw);
    const [head, second] = file.split('/');
    if (head !== 'crates' || !second || second.includes('.')) continue;
    if (Object.hasOwn(CRATE_TEST_MAP, second)) crates.add(second);
    else unknown.add(second);
  }
  if (unknown.size) throw new Error(unknownCrateMessage(unknown));
  return cargoTestsForCrates(crates);
};

// 纯函数：由改动文件清单解析定向测试集。
// 返回 { testFiles, mapped, unmapped, fallback, unknownCrates, crates, cargoTests }：
// - mapped: 命中映射的 test 子目录名（排序去重）
// - unmapped: 未命中映射的改动路径（原样保留在归一化后的仓库根相对形式）
// - fallback: 无任何映射时为 true，testFiles 改用仓库 smoke 兜底
// - crates: 改动命中的已登记 crate 名（排序去重）；cargoTests: 对应 cargo test 命令建模
// - unknownCrates: 恒为空数组（未登记 crate 直接抛错，不返回静默跳过结果）
export const resolveDirectedTests = ({ changedFiles = [], testRoot } = {}) => {
  const root = testRoot ?? join(auditRoot, 'test');
  const mapped = new Set();
  const mappedCrates = new Set();
  const unknownCrates = new Set();
  const unmapped = [];
  for (const raw of changedFiles) {
    const file = stripAuditPrefix(raw);
    if (!file) continue;
    const segments = file.split('/');
    const [head, second] = segments;
    let candidateNames = null;
    if ((head === 'src' || head === 'tools' || head === 'test') && second) {
      candidateNames = [second];
    } else if (head === 'crates' && second) {
      // crates/README.md 之类的根级散文件（带扩展名）按普通未映射路径处理；其余一律按 crate 名查表。
      if (second.includes('.')) {
        unmapped.push(file);
        continue;
      }
      if (!Object.hasOwn(CRATE_TEST_MAP, second)) {
        unknownCrates.add(second);
        unmapped.push(file);
        continue;
      }
      candidateNames = CRATE_TEST_MAP[second].testDirs;
      mappedCrates.add(second);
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
  if (unknownCrates.size) throw new Error(unknownCrateMessage(unknownCrates));
  const mappedList = [...mapped].sort();
  const mappedFiles = mappedList.flatMap((name) => listTestFiles(join(root, name)));
  const fallback = mappedFiles.length === 0;
  const smoke = join(root, 'smoke.test.mjs');
  const testFiles = fallback ? (existsSync(smoke) ? [smoke] : []) : mappedFiles;
  return {
    testFiles,
    mapped: mappedList,
    unmapped,
    fallback,
    unknownCrates: [],
    crates: [...mappedCrates].sort(),
    cargoTests: cargoTestsForCrates(mappedCrates),
  };
};

// 执行已建模的 cargo test 命令（spawn 可注入，单测不启真实 cargo）。
// 任一 crate 非零退出即停止并返回真实退出码（透传，不吞错）。
export const runCargoTests = ({
  cargoTests = [],
  spawn = spawnSync,
  cargoBin = process.env.PR_GATE_CARGO || 'cargo',
  cwd = auditRoot,
  log = console.log,
} = {}) => {
  const results = [];
  for (const cargoTest of cargoTests) {
    log(`[pr-gate] run cargo test (${cargoTest.crate}): ${cargoBin} ${cargoTest.args.join(' ')}`);
    const result = spawn(cargoBin, cargoTest.args, { stdio: 'inherit', cwd });
    const code = typeof result?.status === 'number' ? result.status : 1;
    results.push({ crate: cargoTest.crate, code });
    if (code !== 0) {
      return { ok: false, code: code || 1, failedCrate: cargoTest.crate, results };
    }
  }
  return { ok: true, code: 0, failedCrate: null, results };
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
  const argv = process.argv.slice(2);
  const changedFiles = readChangedFiles(argv);
  let resolved;
  try {
    resolved = resolveDirectedTests({ changedFiles });
  } catch (err) {
    console.log('[pr-gate] directed-tests');
    console.log(`[pr-gate] FAIL：${err.message}`);
    process.exitCode = 1;
    return;
  }
  console.log('[pr-gate] directed-tests');
  console.log(`[pr-gate] changedFiles=${changedFiles.length} mapped=${resolved.mapped.join(',') || '(none)'} fallback=${resolved.fallback}`);
  if (resolved.unmapped.length) console.log(`[pr-gate] unmapped=${resolved.unmapped.join(',')}`);
  for (const cargoTest of resolved.cargoTests) {
    console.log(`[pr-gate] cargoTest(${cargoTest.crate})=${cargoTest.command}`);
  }
  if (argv.includes('--cargo') && resolved.cargoTests.length > 0) {
    const cargoRun = runCargoTests({ cargoTests: resolved.cargoTests });
    if (!cargoRun.ok) {
      console.log(`[pr-gate] FAIL：cargo test 失败（crate=${cargoRun.failedCrate} exit=${cargoRun.code}），拒绝假绿`);
      process.exitCode = cargoRun.code || 1;
      return;
    }
  }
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
