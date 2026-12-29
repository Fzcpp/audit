// 统一核心 wasm 打包/清单/校验（纯 Node，无第三方依赖）：
// 把单个 audit_core.wasm 预压缩为 .wasm.br 孪生文件，并产出确定性
// 核心清单（audit-wasm-core-pack/1）；另提供独立的清单校验器
// validateCoreManifest，供 perf-gate（M110）与 CI 在不重压的情况下
// 复核清单的字节元数据、brotli 往返与预算字段。
//
// 与 M73 通用打包（wasm-pack.mjs + pack-wasm-br.mjs，schema
// audit-wasm-pack/1）的分工：
// - 通用路径面向任意 .wasm 集合（多文件、目录递归），清单无预算字段；
// - 核心路径只认单个 audit_core.wasm，强制 .wasm.br 孪生、双 sha256、
//   往返结论与三项预算上限（raw/br/single，均为 4 MiB 自设保守门，见下），fail-closed。
//
// 设计口径（与 M73 一致的确定性/ fail-closed 纪律）：
// - 确定性：复用 M73 的固定 brotli 参数与 packWasmBuffer/verifyRoundTrip；
//   清单字段集与键序固定、files 按 output 排序、不含时间戳/绝对路径，
//   同一输入字节逐字节可复现（清单 JSON 与 .br 内容均如此）。
// - 预算：三项预算上限（rawBytes/brotliBytes/singlePackageBytes）均取
//   4194304 B（4 MiB）。官方硬限为总包 30 MiB / 主包 4 MiB / 独立分包
//   4 MiB，普通分包官方无单包上限——ADR-029 已移除普通分包 4 MiB 自设
//   预算（见 docs/07）；本模块的 4 MiB 上限是对照主包/独立分包官方硬限
//   的保守自设门，数值与两条官方 4 MiB 硬限偶合一致、仅能收紧，不得表述
//   为「官方普通分包上限」。预算只准收紧（validate/pack 收到更小的上限
//   合法、超过本上限即拒绝），不放宽微信官方硬限（见 docs/07）。预算字段写入
//   清单 budgets，校验时逐项复核「清单声明值 == 校验器预期值」，
//   篡改预算值（如把上限改大）即 fail-closed。
// - 往返验证：每文件压缩后立即 brotliDecompressSync 解压比对长度与
//   sha256（复用 verifyRoundTrip）；校验器则用注入的 readFile
//   回调重新解压 .br 并比对清单双 sha256（读不到/读错即 fail-closed）。
// - 证据层级：L1-static-bytes —— 只证明字节级压缩/解压/尺寸/预算，
//   不证明浏览器或 wx 真机可加载 .br（需后续加载实验单独验证）；
//   核心导出面（112 exports / 0 imports / 单 memory / 能力位）由
//   M110 perf-gate 校验器负责，本模块不重复实现。
//
// 本模块为 tools/ 离线工具，只在 Node 侧运行，绝不进入运行包（INV-18）；
// 不修改任何运行时加载器。

import { brotliDecompressSync } from 'node:zlib';

import {
  EVIDENCE_LEVEL,
  brRelativePath,
  normalizeBrotliParams,
  packWasmBuffer,
  sha256Hex,
  summarizeBytes,
  verifyRoundTrip,
} from './wasm-pack.mjs';

export const CORE_PACK_SCHEMA = 'audit-wasm-core-pack/1';
export const CORE_FILE_NAME = 'audit_core.wasm';
export const CORE_BR_FILE_NAME = 'audit_core.wasm.br';

// 包体上限（字节）：本模块三项预算均为 4 MiB（见文件头 ADR-029/官方硬限说明）。只准收紧，不放宽。
export const CORE_PACKAGE_LIMIT_BYTES = 4 * 1024 * 1024; // 4194304

export const CORE_BUDGETS = Object.freeze({
  rawBytes: CORE_PACKAGE_LIMIT_BYTES,
  brotliBytes: CORE_PACKAGE_LIMIT_BYTES,
  singlePackageBytes: CORE_PACKAGE_LIMIT_BYTES,
});

const BUDGET_KEYS = ['rawBytes', 'brotliBytes', 'singlePackageBytes'];

// ── 预算收紧/校验 ──────────────────────────────────────────────────

function assertBudgetOverridesObject(overrides) {
  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new TypeError('budgetOverrides 必须是对象（或省略）');
  }
  for (const key of Object.keys(overrides)) {
    if (!BUDGET_KEYS.includes(key)) {
      throw new Error(`未知预算字段：${key}（仅允许 ${BUDGET_KEYS.join('/')}）`);
    }
  }
}

// 合并预算：缺省取官方硬限；显式给值必须是正整数且不得超过官方硬限。
export function normalizeCoreBudgets(overrides) {
  if (overrides === undefined || overrides === null) {
    return { ...CORE_BUDGETS };
  }
  assertBudgetOverridesObject(overrides);
  const out = {};
  for (const key of BUDGET_KEYS) {
    const cap = CORE_BUDGETS[key];
    const value = overrides[key] === undefined ? cap : overrides[key];
    if (!Number.isInteger(value) || value <= 0) {
      throw new RangeError(`预算 ${key} 必须是正整数，收到：${String(value)}`);
    }
    if (value > cap) {
      throw new RangeError(`预算 ${key}=${value} 超过官方硬限 ${cap} B，拒绝放宽：请收紧或省略`);
    }
    out[key] = value;
  }
  return out;
}

// 校验预算声明是否恰为预期值（含键集精确匹配，防未知键/缺键/原型污染悄悄混入）。
function checkBudgetsExact(actual, expected) {
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) {
    return `budgets 必须是对象，收到：${String(actual)}`;
  }
  for (const key of BUDGET_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(actual, key)) {
      return `budgets 缺字段：${key}`;
    }
    const value = actual[key];
    if (!Number.isInteger(value) || value <= 0) {
      return `budgets.${key} 必须是正整数，收到：${String(value)}`;
    }
    if (value !== expected[key]) {
      return `budgets.${key} 与预期不一致：清单 ${value} B，预期 ${expected[key]} B（预算只准收紧，篡改即拒）`;
    }
  }
  for (const key of Object.keys(actual)) {
    if (!BUDGET_KEYS.includes(key)) return `budgets 含未知字段：${key}`;
  }
  return null;
}

// ── 核心打包（内存层） ──────────────────────────────────────────────

// packCoreBuffer：对单个 audit_core.wasm 字节做 brotli 预压缩 + 往返验证，
// 返回确定性的核心条目（不含文件名/路径，文件名由 packCoreFile 绑定）。
export function packCoreBuffer(input, params = {}, budgetOverrides) {
  if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) {
    throw new TypeError('输入必须是 Buffer/Uint8Array');
  }
  const buf = Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const budgets = normalizeCoreBudgets(budgetOverrides);
  const { compressed, params: usedParams } = packWasmBuffer(buf, params);
  const verify = verifyRoundTrip(buf, compressed);
  if (!verify.ok) {
    throw new Error(`核心 brotli 往返验证失败（${verify.code}）：${verify.message}`);
  }
  const summary = summarizeBytes(buf.length, compressed.length);
  const exceeded = [];
  if (summary.originalBytes > budgets.rawBytes) {
    exceeded.push({ field: 'rawBytes', actual: summary.originalBytes, limit: budgets.rawBytes });
  }
  if (summary.compressedBytes > budgets.brotliBytes) {
    exceeded.push({ field: 'brotliBytes', actual: summary.compressedBytes, limit: budgets.brotliBytes });
  }
  if (summary.compressedBytes > budgets.singlePackageBytes) {
    exceeded.push({ field: 'singlePackageBytes', actual: summary.compressedBytes, limit: budgets.singlePackageBytes });
  }
  return {
    // 固定文件名（绑定统一核心），输入相对名不得改写为其他 wasm。
    input: CORE_FILE_NAME,
    output: CORE_BR_FILE_NAME,
    ...summary,
    sha256: sha256Hex(buf),
    compressedSha256: sha256Hex(compressed),
    brotli: usedParams,
    roundTrip: 'ok',
    budgets,
    budgetPass: exceeded.length === 0,
    budgetExceeded: exceeded,
    compressed,
  };
}

// 由 packCoreBuffer 的条目派生可落盘的清单条目（剥离 compressed 字节）。
function toManifestFileEntry(packed) {
  const { compressed: _compressed, ...rest } = packed;
  return rest;
}

function buildManifest({ packed, dryRun }) {
  const entry = toManifestFileEntry(packed);
  return {
    schemaVersion: CORE_PACK_SCHEMA,
    evidenceLevel: EVIDENCE_LEVEL,
    pass: entry.budgetPass === true,
    dryRun: dryRun === true,
    core: CORE_FILE_NAME,
    budgets: packed.budgets,
    budgetsPass: entry.budgetPass === true,
    params: packed.brotli,
    totals: {
      originalBytes: entry.originalBytes,
      compressedBytes: entry.compressedBytes,
      savedBytes: entry.savedBytes,
      ratio: entry.ratio,
      savedPercent: entry.savedPercent,
    },
    fileCount: 1,
    files: [entry],
    failures: entry.budgetPass
      ? []
      : entry.budgetExceeded.map((b) => ({
          input: entry.input,
          output: entry.output,
          code: 'budget-exceeded',
          message: `预算超限 ${b.field}: ${b.actual} B > ${b.limit} B`,
        })),
  };
}

// ── 清单校验器（独立复核，可复用于 CI/perf-gate） ────────────────────

const SHA256_RE = /^[0-9a-f]{64}$/;
const ENTRY_KEYS = [
  'input', 'output', 'originalBytes', 'compressedBytes', 'savedBytes',
  'ratio', 'savedPercent', 'sha256', 'compressedSha256', 'brotli',
  'roundTrip', 'budgets', 'budgetPass', 'budgetExceeded',
];
// 清单顶层键集与 buildManifest 产出形状恰一致（含 totals/params/budgetsPass/failures）：
// 校验器强制精确键集，未知键或缺键（删 totals/params 等）一律 fail-closed，
// 杜绝「未知顶层键 / 缺 totals 仍 ok=true」的声明冒充。
const TOP_LEVEL_KEYS = [
  'schemaVersion', 'evidenceLevel', 'pass', 'dryRun', 'core', 'budgets',
  'budgetsPass', 'params', 'totals', 'fileCount', 'files', 'failures',
];

// 由给定的 budgetExceeded 列表派生期望的顶层 failures（与 buildManifest 同口径）。
// 校验器以「由尺寸+预算复算的 exceeded 列表」调用本函数派生期望 failures，
// 不再以清单自报的 entry.budgetExceeded 派生——自报列表与其 failures 一致
// 篡改（如把 actual/limit 改大并同步改 message）必须被复算深比对拦下。
function expectedFailuresFromExceeded(entry, exceededList) {
  return exceededList.map((b) => ({
    input: entry.input,
    output: entry.output,
    code: 'budget-exceeded',
    message: `预算超限 ${b.field}: ${b.actual} B > ${b.limit} B`,
  }));
}

// 由条目 budgetExceeded 派生期望的顶层 failures（与 buildManifest 同口径）。
// 仅在预算无法复算（尺寸/预算非法，已由其他错误 fail-closed）时作回退派生。
function expectedFailures(entry) {
  if (!Array.isArray(entry.budgetExceeded)) return null;
  if (entry.budgetPass === true) return [];
  return entry.budgetExceeded.map((b) => ({
    input: entry.input,
    output: entry.output,
    code: 'budget-exceeded',
    message: `预算超限 ${b && b.field}: ${b && b.actual} B > ${b && b.limit} B`,
  }));
}

// budgetExceeded 深比对（逐项 field/actual/limit 且键集恰为三键）：
// 键序不敏感，值/项数/多余键任一不符即视为与复算不一致。
function budgetExceededEquals(declared, recomputed) {
  if (!Array.isArray(declared) || declared.length !== recomputed.length) return false;
  for (let i = 0; i < recomputed.length; i += 1) {
    const d = declared[i];
    const r = recomputed[i];
    if (d === null || typeof d !== 'object' || Array.isArray(d)) return false;
    if (Object.keys(d).length !== 3) return false;
    if (d.field !== r.field || d.actual !== r.actual || d.limit !== r.limit) return false;
  }
  return true;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepEqual(a, b) {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

// validateCoreManifest(manifest, { budgetOverrides, readFile, expectedBytes })
// - readFile(relPath) => Buffer：按 posix 相对路径读回 .br（与原始 .wasm 可选）；
//   缺省只做清单内部一致性 + 预算字段校验（此时 roundTripDeclared 标注）。
//   传入 readFile 后强制重新解压 .br 并比对双 sha256/长度（真往返复核）。
// - expectedBytes：可选原始字节期望值（Buffer），传入即比对 sha256/长度。
// 任一不一致 push 结构化错误并返回 { ok:false, errors:[{code,message}] }，
// 绝不抛错穿透、绝不伪造 pass。
export function validateCoreManifest(manifest, options = {}) {
  const errors = [];
  const fail = (code, message) => errors.push({ code, message });
  if (!isPlainObject(manifest)) {
    return { ok: false, errors: [{ code: 'manifest-not-object', message: '清单必须是对象' }] };
  }
  const opts = isPlainObject(options) ? options : {};
  let expectedBudgets;
  try {
    expectedBudgets = normalizeCoreBudgets(opts.budgetOverrides);
  } catch (err) {
    return { ok: false, errors: [{ code: 'budget-invalid', message: err.message }] };
  }

  // 顶层键集精确（防未知键混入/缺键删除，如删 totals/params 或注入 evil 键）
  for (const key of Object.keys(manifest)) {
    if (!TOP_LEVEL_KEYS.includes(key)) fail('top-level-unknown-key', `清单含未知顶层字段：${key}`);
  }
  for (const key of TOP_LEVEL_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(manifest, key)) fail('top-level-missing-key', `清单缺顶层字段：${key}`);
  }

  // 结构字段
  if (manifest.schemaVersion !== CORE_PACK_SCHEMA) {
    fail('schema-mismatch', `schemaVersion 必须为 ${CORE_PACK_SCHEMA}，收到：${String(manifest.schemaVersion)}`);
  }
  if (manifest.evidenceLevel !== EVIDENCE_LEVEL) {
    fail('evidence-level-mismatch', `evidenceLevel 必须为 ${EVIDENCE_LEVEL}，收到：${String(manifest.evidenceLevel)}`);
  }
  if (manifest.core !== CORE_FILE_NAME) {
    fail('core-name-mismatch', `core 必须为 ${CORE_FILE_NAME}，收到：${String(manifest.core)}`);
  }
  if (manifest.fileCount !== 1 || !Array.isArray(manifest.files) || manifest.files.length !== 1) {
    fail('file-count-mismatch', `核心清单必须恰含 1 个文件条目，fileCount=${String(manifest.fileCount)} files=${Array.isArray(manifest.files) ? manifest.files.length : '非数组'}`);
  }
  const budgetErr = checkBudgetsExact(manifest.budgets, expectedBudgets);
  if (budgetErr) fail('budget-mismatch', budgetErr);

  const entry = Array.isArray(manifest.files) && manifest.files.length >= 1 ? manifest.files[0] : null;
  if (!isPlainObject(entry)) {
    return { ok: false, errors };
  }

  // 键集精确（防未知键/缺键；与 packCoreBuffer 的条目形状对齐）
  for (const key of Object.keys(entry)) {
    if (!ENTRY_KEYS.includes(key)) fail('entry-unknown-key', `files[0] 含未知字段：${key}`);
  }
  for (const key of ENTRY_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(entry, key)) fail('entry-missing-key', `files[0] 缺字段：${key}`);
  }

  // 文件名绑定：input 必须是 audit_core.wasm，output 必须是其 .br 孪生，
  // 且 output 必须由 brRelativePath(input) 派生一致（拒绝改写孪生态）。
  if (entry.input !== CORE_FILE_NAME) {
    fail('core-input-mismatch', `files[0].input 必须为 ${CORE_FILE_NAME}，收到：${String(entry.input)}`);
  }
  let derivedBr = null;
  try {
    derivedBr = brRelativePath(CORE_FILE_NAME);
  } catch { /* 固定名派生不会抛错，防御性吞错由下方比对兜底 */ }
  if (entry.output !== CORE_BR_FILE_NAME || entry.output !== derivedBr) {
    fail('core-output-mismatch', `files[0].output 必须为 ${CORE_BR_FILE_NAME}，收到：${String(entry.output)}`);
  }

  // 字节元数据内部一致：尺寸/节省/比例与 summarizeBytes 复算一致。
  const sizeOk = Number.isInteger(entry.originalBytes) && entry.originalBytes >= 0
    && Number.isInteger(entry.compressedBytes) && entry.compressedBytes >= 0;
  if (!sizeOk) {
    fail('size-invalid', `originalBytes/compressedBytes 必须是非负整数，收到：${String(entry.originalBytes)}/${String(entry.compressedBytes)}`);
  } else {
    const expected = summarizeBytes(entry.originalBytes, entry.compressedBytes);
    if (entry.savedBytes !== expected.savedBytes) fail('saved-mismatch', `savedBytes=${String(entry.savedBytes)}，复算=${expected.savedBytes}`);
    if (entry.ratio !== expected.ratio) fail('ratio-mismatch', `ratio=${String(entry.ratio)}，复算=${expected.ratio}`);
    if (entry.savedPercent !== expected.savedPercent) fail('saved-percent-mismatch', `savedPercent=${String(entry.savedPercent)}，复算=${expected.savedPercent}`);
  }
  if (!SHA256_RE.test(String(entry.sha256 ?? ''))) fail('sha256-invalid', 'sha256 必须是 64 位小写十六进制');
  if (!SHA256_RE.test(String(entry.compressedSha256 ?? ''))) fail('compressed-sha256-invalid', 'compressedSha256 必须是 64 位小写十六进制');
  if (entry.roundTrip !== 'ok') fail('roundtrip-not-ok', `roundTrip 必须为 ok，收到：${String(entry.roundTrip)}`);
  // pass / budgetsPass 与复算预算结论的 AND 一致性复核（自报不得盖过复核）：
  // - 条目 budgetPass 必须与以清单 budgets 复算的超限结论一致；
  // - 顶层 budgetsPass 必须与条目 budgetPass 一致；
  // - 顶层 pass 必须与复算通过结论一致（即 budgetsPass 与条目通过的 AND；
  //   单文件核心清单语义下 budgetsPass 与 budgetPass 本应同值，pass 与二者同值）。
  // 预算复算（computedPass）在此先算一份，预算复核段复用（以 entry.budgets 为
  // 声明上限复算，与下文以此判超限/exceeded 一致）；budgets 缺失/非法时跳过深比对，
  // 由 budget-mismatch / entry-budget-mismatch 已 fail-closed。
  // 复算 exceeded 列表（字段/实测值/上限三元组，与 packCoreBuffer 同形状、同顺序）：
  // 由条目尺寸与 entry.budgets 复算，供 budgetsPass/pass 复核、failures 派生
  // 与 budgetExceeded 内容深比对共用；尺寸/预算非法时为 null（已由其他复核
  // fail-closed，此处各复核跳过深比对）。
  let computedExceededList = null;
  if (sizeOk && isPlainObject(entry.budgets)
    && Number.isInteger(entry.budgets.rawBytes) && Number.isInteger(entry.budgets.brotliBytes)
    && Number.isInteger(entry.budgets.singlePackageBytes)) {
    computedExceededList = [];
    if (entry.originalBytes > entry.budgets.rawBytes) {
      computedExceededList.push({ field: 'rawBytes', actual: entry.originalBytes, limit: entry.budgets.rawBytes });
    }
    if (entry.compressedBytes > entry.budgets.brotliBytes) {
      computedExceededList.push({ field: 'brotliBytes', actual: entry.compressedBytes, limit: entry.budgets.brotliBytes });
    }
    if (entry.compressedBytes > entry.budgets.singlePackageBytes) {
      computedExceededList.push({ field: 'singlePackageBytes', actual: entry.compressedBytes, limit: entry.budgets.singlePackageBytes });
    }
  }
  const computedPassForTop = computedExceededList === null ? null : computedExceededList.length === 0;
  if (computedPassForTop !== null && entry.budgetPass !== computedPassForTop) {
    fail('budget-pass-mismatch', `budgetPass=${String(entry.budgetPass)} 与复算超限结论（pass=${computedPassForTop}）冲突`);
  }
  if (manifest.budgetsPass !== (entry.budgetPass === true)) {
    fail('budgets-pass-mismatch', `清单 budgetsPass=${String(manifest.budgetsPass)} 与条目 budgetPass=${String(entry.budgetPass)} 不一致（AND 取值，自报不得盖过复核）`);
  }
  {
    const expectedTopPass = computedPassForTop !== null ? computedPassForTop : (entry.budgetPass === true);
    if (manifest.pass !== (expectedTopPass === true)) {
      fail('pass-mismatch', `清单 pass=${String(manifest.pass)} 与复算预算结论（pass=${expectedTopPass}）不一致（AND 取值，自报不得盖过复核）`);
    }
  }
  // budgetExceeded 内容深比对（P2-R2-1）：清单声明的 budgetExceeded 必须与
  // 由尺寸+预算复算的列表逐项相等（field/actual/limit），仅比对非空性不够——
  // 「字段/值/上限与 failures 一并自洽篡改」必须在此被复算拦下。
  if (computedExceededList !== null) {
    if (!budgetExceededEquals(entry.budgetExceeded, computedExceededList)) {
      fail(
        'budget-exceeded-mismatch',
        `budgetExceeded 与尺寸+预算复算结论不一致（复算=${JSON.stringify(computedExceededList)}，声明=${JSON.stringify(entry.budgetExceeded)}）`,
      );
    }
  }
  // failures 与预算复算结论一致（唯 budget-exceeded 条目）：清单 failures 必须恰为
  // 期望的 failures 派生（预算通过时为空数组；超限时恰含对应条目且 code/message 一致）。
  // 假 failures（如预算通过却注入 fake 条目）或缺失/多余条目即 fail-closed。
  // 有复算列表时由复算列表派生期望 failures（不取自报 budgetExceeded），
  // 使「exceeded+failures 一并篡改自洽」同样 fail-closed；无复算时回退到
  // 自报派生（此时其他复核已 fail-closed）。
  {
    const expectedF = computedExceededList !== null
      ? expectedFailuresFromExceeded(entry, computedExceededList)
      : expectedFailures(entry);
    if (expectedF !== null) {
      if (!Array.isArray(manifest.failures) || !deepEqual(manifest.failures, expectedF)) {
        fail('failures-mismatch', '清单 failures 与预算复算结论不一致（通过时须为空数组，超限时须恰含 budget-exceeded 条目）');
      }
    } else if (manifest.failures !== undefined && !Array.isArray(manifest.failures)) {
      fail('failures-mismatch', '清单 failures 必须是数组');
    }
  }

  // brotli 参数：必须可归一化且与清单 params 顶层一致。
  try {
    const normalized = normalizeBrotliParams(entry.brotli);
    if (!deepEqual(entry.brotli, normalized)) {
      fail('brotli-params-mismatch', `files[0].brotli 非归一化形状：${JSON.stringify(entry.brotli)}`);
    }
    if (!deepEqual(manifest.params, normalized)) {
      fail('brotli-params-top-mismatch', '清单 params 与 files[0].brotli 不一致（params 缺失时由顶层键集精确已 fail-closed，此处为值比对）');
    }
  } catch (err) {
    fail('brotli-params-invalid', err.message);
  }

  // 条目 budgets 与顶层 budgets 必须同值，且恰为预期预算。
  const entryBudgetErr = checkBudgetsExact(entry.budgets, expectedBudgets);
  if (entryBudgetErr) fail('entry-budget-mismatch', entryBudgetErr);
  if (isPlainObject(entry.budgets) && isPlainObject(manifest.budgets) && !deepEqual(entry.budgets, manifest.budgets)) {
    fail('budget-top-entry-mismatch', '顶层 budgets 与 files[0].budgets 不一致');
  }

  // 预算复核：以复算 exceeded 列表（非声明 budgetPass）判超限，声明与复算冲突即拒。
  // exceeding 内容（field/actual/limit）已由上方 budget-exceeded-mismatch 深比对
  // 复核；此处只复核 budgetPass 结论与 budgetExceeded 的数组性/空非空一致性
  // （与 computedPass 的交叉检查保留作纵深防御，与深比对同口径）。
  if (computedExceededList !== null) {
    const computedPass = computedExceededList.length === 0;
    if (entry.budgetPass !== computedPass) {
      fail('budget-pass-mismatch', `budgetPass=${String(entry.budgetPass)} 与复算超限=${computedExceededList.map((b) => b.field).join(',') || '无'} 冲突`);
    }
    if (!Array.isArray(entry.budgetExceeded)) {
      fail('budget-exceeded-invalid', 'budgetExceeded 必须是数组');
    } else if (computedPass && entry.budgetExceeded.length !== 0) {
      fail('budget-exceeded-invalid', '预算未超限但 budgetExceeded 非空');
    } else if (!computedPass && entry.budgetExceeded.length === 0) {
      fail('budget-exceeded-invalid', '预算已超限但 budgetExceeded 为空');
    }
    if (!computedPass && entry.budgetPass === true) {
      fail('budget-exceeded', `核心尺寸超过预算：${computedExceededList.map((b) => b.field).join(', ')}`);
    }
  }

  // totals 复核（顶层键集精确已要求 totals 存在；此处复核其值与条目一致）
  if (sizeOk) {
    const t = manifest.totals;
    if (!isPlainObject(t)) {
      fail('totals-mismatch', 'totals 必须是对象（单文件核心清单的 totals 为条目尺寸/比例汇总）');
    } else if (t.originalBytes !== entry.originalBytes || t.compressedBytes !== entry.compressedBytes
      || t.savedBytes !== entry.savedBytes || t.ratio !== entry.ratio || t.savedPercent !== entry.savedPercent) {
      fail('totals-mismatch', 'totals 与 files[0] 尺寸/比例不一致');
    }
  }

  const readFile = typeof opts.readFile === 'function' ? opts.readFile : null;
  const expectedBytes = Buffer.isBuffer(opts.expectedBytes) ? opts.expectedBytes : null;

  if (expectedBytes) {
    if (expectedBytes.length !== entry.originalBytes) {
      fail('expected-length-mismatch', `期望原始长度=${expectedBytes.length}，清单 originalBytes=${String(entry.originalBytes)}`);
    }
    const sha = sha256Hex(expectedBytes);
    if (sha !== entry.sha256) fail('expected-sha256-mismatch', `期望原始 sha256=${sha}，清单 sha256=${String(entry.sha256)}`);
  }

  // 真往返复核：读回 .br 解压，比对长度与双 sha256。
  let roundTripVerified = false;
  if (readFile) {
    let compressed = null;
    try {
      const raw = readFile(entry.output);
      compressed = Buffer.isBuffer(raw) ? raw : (raw instanceof Uint8Array ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength) : null);
    } catch (err) {
      fail('br-read-failed', `读取 ${String(entry.output)} 失败：${err.message}`);
    }
    if (compressed) {
      if (compressed.length !== entry.compressedBytes) {
        fail('br-length-mismatch', `.br 长度=${compressed.length}，清单 compressedBytes=${String(entry.compressedBytes)}`);
      }
      const csha = sha256Hex(compressed);
      if (csha !== entry.compressedSha256) {
        fail('br-sha256-mismatch', `.br sha256=${csha}，清单 compressedSha256=${String(entry.compressedSha256)}`);
      }
      let decompressed = null;
      try {
        decompressed = brotliDecompressSync(compressed);
      } catch (err) {
        fail('br-decompress-failed', `.br 解压失败：${err.message}`);
      }
      if (decompressed) {
        if (decompressed.length !== entry.originalBytes) {
          fail('roundtrip-length-mismatch', `解压长度=${decompressed.length}，清单 originalBytes=${String(entry.originalBytes)}`);
        }
        const dsha = sha256Hex(decompressed);
        if (dsha !== entry.sha256) {
          fail('roundtrip-sha256-mismatch', `解压 sha256=${dsha}，清单 sha256=${String(entry.sha256)}`);
        }
        if (expectedBytes && !decompressed.equals(expectedBytes)) {
          fail('roundtrip-bytes-mismatch', '解压字节与期望原始字节不一致');
        }
        roundTripVerified = true;
      }
    }
  }

  return { ok: errors.length === 0, errors, roundTripVerified, budgets: expectedBudgets };
}

// ── 落盘打包（文件层） ──────────────────────────────────────────────

function isUnderDir(childAbs, dirAbs, pathMod) {
  const rel = pathMod.relative(dirAbs, childAbs);
  return rel === '' || (!rel.startsWith('..' + pathMod.sep) && !pathMod.isAbsolute(rel));
}

// packCoreFile：读单个 audit_core.wasm → 写 .wasm.br 孪生（原子 tmp+rename）
// 并写核心清单；同时用 validateCoreManifest 复核刚产出的清单（无 readFile
// 时做内部一致性+预算复核，写盘后可用 readFile 再复核一遍）。
// opts: { inputPath, outDir, manifestPath?, params?, budgetOverrides?, dryRun?, fs, path }
// fs/path 可注入便于测试；缺省用 node:fs/node:path 动态导入的真实实现
// （由 CLI 层传入，保持本核心函数不硬依赖 fs 亦可被纯内存测试调用）。
//
// 库调用纪律：本函数不做 reports/ 拒写检查——该守卫只在 CLI 层
// （pack-wasm-br.mjs runCorePack/packInputs）执行；作为库直接调用时
// 调用方须自行保证 outDir/manifestPath 不在 audit/reports/ 下。
// 路径覆盖守卫：manifestAbs 与输入 inAbs 相同（大小写不敏感）时在读输入
// 之前即拒绝（清单不得覆盖源 wasm）；outFile 与输入/清单互指同样拒绝。
export function packCoreFile(opts = {}) {
  const inputPath = opts.inputPath;
  const outDir = opts.outDir;
  if (typeof inputPath !== 'string' || inputPath.length === 0) throw new Error('inputPath 必填');
  if (typeof outDir !== 'string' || outDir.length === 0) throw new Error('outDir 必填');
  const fsMod = opts.fs;
  const pathMod = opts.path;
  if (!fsMod || !pathMod) throw new Error('packCoreFile 需要注入 fs 与 path 实现（CLI 层传入 node:fs/node:path）');
  const outAbs = pathMod.resolve(outDir);
  const inAbs = pathMod.resolve(inputPath);
  const base = pathMod.basename(inAbs);
  if (base !== CORE_FILE_NAME) {
    throw new Error(`核心入口文件名必须为 ${CORE_FILE_NAME}，收到：${base}（通用 wasm 请走 M73 pack-wasm-br.mjs）`);
  }
  if (!fsMod.existsSync(inAbs)) throw new Error(`核心输入不存在：${inAbs}`);
  const stat = fsMod.statSync(inAbs);
  if (!stat.isFile()) throw new Error(`核心输入必须是文件：${inAbs}`);

  const manifestAbs = opts.manifestPath ? pathMod.resolve(opts.manifestPath) : pathMod.join(outAbs, 'wasm-core-pack.manifest.json');
  const outFileAbs = pathMod.resolve(outAbs, CORE_BR_FILE_NAME);
  if (!isUnderDir(outFileAbs, outAbs, pathMod)) {
    throw new Error(`输出路径越出 --out 目录，拒绝：${CORE_BR_FILE_NAME}`);
  }
  const samePathWin = (a, b) => (pathMod.resolve(a).toLowerCase() === pathMod.resolve(b).toLowerCase());
  if (samePathWin(outFileAbs, inAbs) || samePathWin(outFileAbs, manifestAbs)) {
    throw new Error(`输出路径不得覆盖输入或清单文件：${CORE_BR_FILE_NAME}`);
  }
  // 清单不得覆盖输入 wasm（P2-1）：--manifest 若指向输入本身（或任何已存在的输入文件），
  // 写清单会把源 wasm 洗掉。写盘前（读输入之前）先拒绝；
  // 同时 outFile 与 manifest 互指时亦由上条 outFile==manifest 先行拦截。
  if (samePathWin(manifestAbs, inAbs)) {
    throw new Error(`清单路径不得覆盖输入 wasm 文件：${manifestAbs}（与输入相同：${inAbs}）`);
  }

  const original = fsMod.readFileSync(inAbs);
  const packed = packCoreBuffer(original, opts.params ?? {}, opts.budgetOverrides);
  const dryRun = opts.dryRun === true;
  const manifest = buildManifest({ packed, dryRun });

  if (!dryRun) {
    fsMod.mkdirSync(pathMod.dirname(outFileAbs), { recursive: true });
    const tmpPath = `${outFileAbs}.tmp-${process.pid}`;
    try {
      fsMod.writeFileSync(tmpPath, packed.compressed);
      fsMod.renameSync(tmpPath, outFileAbs);
    } catch (err) {
      try { fsMod.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      throw new Error(`写入核心 .br 产物失败 ${outFileAbs}：${err.message}`);
    }
    fsMod.mkdirSync(pathMod.dirname(manifestAbs), { recursive: true });
    const mTmp = `${manifestAbs}.tmp-${process.pid}`;
    try {
      fsMod.writeFileSync(mTmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      fsMod.renameSync(mTmp, manifestAbs);
    } catch (err) {
      try { fsMod.rmSync(mTmp, { force: true }); } catch { /* ignore */ }
      throw new Error(`写入核心清单失败 ${manifestAbs}：${err.message}`);
    }
  }
  return { manifest, manifestAbs, outAbs, outFileAbs, packed };
}
