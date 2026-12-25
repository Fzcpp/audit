import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { KNOWN_GAME_IDS } from '../../src/opt-in/config.mjs';
import { validateOptInConfig } from '../../src/opt-in/config.mjs';
import { openTemplateDescriptors } from '../../src/ir-loader/load-template.mjs';
import { planGameOptInConfig } from './game-plan-core.mjs';
import { planOptInConfig } from './planner-core.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_ROOT = path.resolve(SCRIPT_DIR, '..', '..');

export const USAGE = `用法:
  node tools/opt-in-planner/run-opt-in-planner.mjs [选项]

选项:
  --manifest <path>          编译 IR manifest（如 reports/compiled-ir/manifest.json）或含 descriptors 的模板清单 JSON
  --air1-manifest <path>     AIR1 二进制目录的 manifest JSON（与 --manifest 同义，可叠加读取 .air1 描述符）
  --m0a-report <path>        M0a 静态扫描报告 JSON（如 reports/m0a/m0a-results.json）
  --m0b-report <path>        M0b 运行时采样报告 JSON（可重复传入；辅助挑选候选模板）
  --lk2-manifest <path>      lk2-prebake manifest.json（读取其中 binaries[].file 指向的 AIR1 包）
  --candidates <path|json>   候选组件 JSON 文件路径或直接 JSON 字符串（数组或 { gameId, candidates: [...] }）
  --game <id>                目标 gameId（默认 clash-royale，须属于 KNOWN_GAME_IDS）
  --mode <mode>              给候选统一指定默认 mode（auto|ir|reconcile|off，默认 auto）
  --builtin-example <game>   基于仓库内真实 reports/compiled-ir 与 reports/m0a 生成指定游戏的内置示例候选
  --game-plan <game>         基于只读 reports/m0a 与 reports/m0b 生成游戏级 opt-in 静态计划（未知 gameId / 夹具缺失 / 组件缺失均拒绝）
  --out <path>               输出文件路径（仅写 JSON；拒绝指向 reports/、src/、docs/、kernel/、games/、.git、package.json 等受保护路径；
                             已存在文件默认拒绝覆盖，需显式传 --force；父目录 realpath 防符号链接越界）
  --force                    允许覆盖 --out 指定的已存在文件（受保护目录与受保护文件仍拒绝）
  --no-m0b                   内置示例不读取默认 M0b 报告
  --help, -h                 显示帮助

说明:
  未传 --out 时仅向 stdout 输出格式化 JSON，不往仓库写任何文件。
  输出结构: { config, report }，其中 config 已通过 src/opt-in/config.mjs 的 validateOptInConfig 权威校验。
  --game-plan 仅生成静态配置计划（基于只读 M0a/M0b 报告与可选模板描述符），与 --candidates/--builtin-example/--mode/--no-m0b 互斥，
  不代表真游戏 Chrome 同源码双跑或任何硬门结论；
  --game-plan 未显式传 --m0a-report / --m0b-report 时读取默认只读报告 reports/m0a/m0a-results.json 与 reports/m0b/runtime-<game>.json，
  任一夹具缺失或报告缺少目标游戏数据时明确报错退出，不臆造组件。`;

const VALUE_FLAGS = new Map([
  ['--manifest', 'manifest'],
  ['--air1-manifest', 'air1Manifest'],
  ['--m0a-report', 'm0aReport'],
  ['--m0b-report', 'm0bReports'],
  ['--lk2-manifest', 'lk2Manifest'],
  ['--candidates', 'candidates'],
  ['--game', 'gameId'],
  ['--mode', 'defaultMode'],
  ['--builtin-example', 'builtinExample'],
  ['--game-plan', 'gamePlan'],
  ['--out', 'out'],
]);

function readJsonFile(filePath, label) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`读取${label}失败 (${filePath}): ${err && err.message ? err.message : String(err)}`);
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`解析${label} JSON 失败 (${filePath}): ${err && err.message ? err.message : String(err)}`);
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectPackageBinaryFiles(manifest, manifestPath, kindLabel) {
  const manifestDir = path.dirname(path.resolve(manifestPath));
  const results = [];
  const gameEntries = Array.isArray(manifest && manifest.games) ? manifest.games : [];
  for (const game of gameEntries) {
    if (!isPlainObject(game) || typeof game.file !== 'string' || !game.file.endsWith('.air1')) continue;
    results.push({
      gameId: typeof game.gameId === 'string' ? game.gameId : undefined,
      absPath: path.resolve(manifestDir, game.file),
      sourceLabel: `${kindLabel}:${game.file}`,
    });
  }
  const binaries = Array.isArray(manifest && manifest.binaries) ? manifest.binaries : [];
  for (const item of binaries) {
    if (!isPlainObject(item) || typeof item.file !== 'string' || !item.file.endsWith('.air1')) continue;
    const base = path.basename(item.file, '.air1');
    results.push({
      gameId: KNOWN_GAME_IDS.includes(base) ? base : undefined,
      absPath: path.resolve(manifestDir, item.file),
      sourceLabel: `${kindLabel}:${item.file}`,
    });
  }
  return results;
}

function loadBinaryDescriptors(binaryRefs) {
  const byGame = {};
  const flat = [];
  const seenPath = new Set();
  for (const ref of binaryRefs) {
    const key = `${ref.gameId || ''}::${ref.absPath}`;
    if (seenPath.has(key)) continue;
    seenPath.add(key);
    if (!fs.existsSync(ref.absPath)) continue;
    const bytes = fs.readFileSync(ref.absPath);
    const descriptors = openTemplateDescriptors(bytes);
    if (ref.gameId) {
      if (!byGame[ref.gameId]) byGame[ref.gameId] = [];
      byGame[ref.gameId].push(...descriptors);
    }
    flat.push(...descriptors.map((d) => ({ ...d, gameId: ref.gameId || d.gameId, templateId: typeof d.templateId === 'string' ? d.templateId : undefined, templateIndex: d.templateIndex })));
  }
  return { byGame, flat };
}

export function loadInputsForCli(parsed, options = {}) {
  const auditRoot = options.auditRoot ? path.resolve(options.auditRoot) : AUDIT_ROOT;
  const defaultManifestPath = path.join(auditRoot, 'reports', 'compiled-ir', 'manifest.json');
  const defaultM0aPath = path.join(auditRoot, 'reports', 'm0a', 'm0a-results.json');

  const manifestPath = parsed.manifest || parsed.air1Manifest || (fs.existsSync(defaultManifestPath) ? defaultManifestPath : null);
  let manifest = null;
  const binaryRefs = [];
  if (manifestPath) {
    manifest = readJsonFile(path.resolve(manifestPath), '编译 IR manifest');
    binaryRefs.push(...collectPackageBinaryFiles(manifest, manifestPath, 'manifest'));
  }

  if (parsed.lk2Manifest) {
    const lk2Manifest = readJsonFile(path.resolve(parsed.lk2Manifest), 'lk2-prebake manifest');
    binaryRefs.push(...collectPackageBinaryFiles(lk2Manifest, parsed.lk2Manifest, 'lk2-manifest'));
  }

  const m0aPath = parsed.m0aReport || (parsed.builtinExample || fs.existsSync(defaultM0aPath) ? defaultM0aPath : null);
  const m0aReport = m0aPath && fs.existsSync(path.resolve(m0aPath))
    ? readJsonFile(path.resolve(m0aPath), 'M0a 报告')
    : undefined;

  const m0bReports = [];
  if (!parsed.noM0b) {
    const paths = parsed.m0bReports && parsed.m0bReports.length > 0
      ? parsed.m0bReports
      : (parsed.builtinExample ? [
        path.join(auditRoot, 'reports', 'm0b', `runtime-${parsed.builtinExample}.json`),
        path.join(auditRoot, 'reports', 'm0b', 'runtime-clash-royale.json'),
        path.join(auditRoot, 'reports', 'm0b', 'runtime-boxhead.json'),
      ] : []);
    const seen = new Set();
    for (const p of paths) {
      const abs = path.resolve(p);
      if (seen.has(abs) || !fs.existsSync(abs)) continue;
      seen.add(abs);
      m0bReports.push(readJsonFile(abs, 'M0b 报告'));
    }
  }

  const decoded = loadBinaryDescriptors(binaryRefs);
  const templateDescriptors = {};
  for (const [gid, list] of Object.entries(decoded.byGame)) {
    templateDescriptors[gid] = list;
  }

  return {
    manifest: manifest || undefined,
    m0aReport,
    m0bReports: m0bReports.length > 0 ? m0bReports : undefined,
    templateDescriptors: Object.keys(templateDescriptors).length > 0 ? templateDescriptors : undefined,
    decodedDescriptors: decoded.flat,
  };
}

function extractDescriptorsFromJsonManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') return null;
  if (Array.isArray(manifest.descriptors)) return manifest.descriptors;
  if (Array.isArray(manifest.templates) && manifest.templates.some((t) => isPlainObject(t) && (Array.isArray(t.slots) || typeof t.templateId === 'string'))) {
    return manifest.templates;
  }
  return null;
}

function parseCandidatesValue(raw, defaultMode) {
  if (raw === undefined || raw === null) return undefined;
  let data;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        data = JSON.parse(trimmed);
      } catch (err) {
        throw new Error(`--candidates 内联 JSON 解析失败: ${err && err.message ? err.message : String(err)}`);
      }
    } else {
      data = readJsonFile(path.resolve(raw), '候选组件文件');
    }
  } else {
    data = raw;
  }

  let candidates;
  let gameId;
  const extraTemplates = [];
  const extraTemplateDescriptors = [];
  if (Array.isArray(data)) {
    candidates = data;
  } else if (isPlainObject(data)) {
    gameId = data.gameId;
    if (data.templates !== undefined) extraTemplates.push(...(Array.isArray(data.templates) ? data.templates : [data.templates]));
    if (data.templateDescriptors !== undefined) {
      extraTemplateDescriptors.push(data.templateDescriptors);
    }
    if (Array.isArray(data.candidates)) candidates = data.candidates;
    else if (isPlainObject(data.components) || isPlainObject(data.candidates)) {
      const map = data.components || data.candidates;
      candidates = Object.keys(map).sort().map((key) => {
        const entry = map[key];
        if (entry === false || entry === 'off' || (isPlainObject(entry) && entry.mode === 'off' && entry.templateId === undefined)) {
          return { componentKey: key, mode: 'off' };
        }
        return { componentKey: key, ...entry };
      });
    } else {
      const reservedTopKeys = new Set(['gameId', 'enabledGames', 'budget', 'templates', 'templateDescriptors', 'descriptors']);
      candidates = Object.keys(data).filter((k) => !reservedTopKeys.has(k)).sort().map((key) => {
        const entry = data[key];
        if (entry === false || entry === 'off') return { componentKey: key, mode: 'off' };
        if (!isPlainObject(entry)) throw new Error(`--candidates 组件 '${key}' 必须是普通对象、false 或 'off'`);
        return { componentKey: key, ...entry };
      });
      if (candidates.length === 0 && Array.isArray(data.descriptors)) {
        extraTemplates.push(...data.descriptors);
      }
    }
  } else {
    throw new Error('--candidates 必须是 JSON 数组或对象');
  }

  if (defaultMode && defaultMode !== 'auto') {
    candidates = candidates.map((c) => ({ ...c, mode: c.mode !== undefined ? c.mode : defaultMode }));
  }
  const out = { candidates, gameId };
  if (extraTemplates.length > 0) out.templates = extraTemplates;
  if (extraTemplateDescriptors.length > 0) out.extraTemplateDescriptors = extraTemplateDescriptors;
  if (isPlainObject(data) && Array.isArray(data.enabledGames)) out.enabledGames = data.enabledGames.slice();
  if (isPlainObject(data) && isPlainObject(data.budget)) out.budget = data.budget;
  return out;
}

function mergeTemplateDescriptorSources(primary, extraList) {
  if (!extraList || extraList.length === 0) return primary;
  if (!primary) {
    if (extraList.length === 1 && !Array.isArray(extraList[0])) return extraList[0];
    return extraList.flat();
  }
  const base = Array.isArray(primary) ? primary.slice() : [primary];
  for (const item of extraList) {
    if (Array.isArray(item)) base.push(...item);
    else base.push(item);
  }
  return base;
}

function isInsideOrSame(parent, target) {
  const rel = path.relative(path.resolve(parent), path.resolve(target));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function realpathWithMissingTail(targetPath) {
  let current = path.resolve(targetPath);
  const missingSegments = [];
  while (true) {
    if (fs.existsSync(current)) {
      let realBase;
      try {
        realBase = fs.realpathSync(current);
      } catch (err) {
        throw new Error(`无法解析 --out 父目录真实路径 (${current}): ${err && err.message ? err.message : String(err)}`);
      }
      return missingSegments.length === 0 ? realBase : path.join(realBase, ...missingSegments.reverse());
    }
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(targetPath);
    missingSegments.push(path.basename(current));
    current = parent;
  }
}

export function validateOutputFilePath(outPath, options = {}) {
  if (!outPath || typeof outPath !== 'string' || outPath.trim() === '') {
    throw new Error('--out 输出路径不能为空');
  }
  const auditRoot = options.auditRoot ? path.resolve(options.auditRoot) : AUDIT_ROOT;
  const workspaceRoot = path.resolve(auditRoot, '..');
  const resolved = path.resolve(outPath);
  const realResolved = realpathWithMissingTail(resolved);
  const realAuditRoot = realpathWithMissingTail(auditRoot);
  const realWorkspaceRoot = realpathWithMissingTail(workspaceRoot);

  const protectedDirPairs = [
    ['reports', path.join(auditRoot, 'reports')],
    ['src', path.join(auditRoot, 'src')],
    ['docs', path.join(auditRoot, 'docs')],
    ['tools', path.join(auditRoot, 'tools')],
    ['test', path.join(auditRoot, 'test')],
    ['crates', path.join(auditRoot, 'crates')],
    ['kernel', path.join(auditRoot, 'kernel')],
    ['audit/kernel', path.join(auditRoot, 'kernel')],
    ['games', path.join(workspaceRoot, 'games')],
    ['.git', path.join(workspaceRoot, '.git')],
    ['.tower', path.join(workspaceRoot, '.tower')],
    ['.team', path.join(workspaceRoot, '.team')],
    ['audit/.git', path.join(auditRoot, '.git')],
  ];
  const realProtectedDirs = protectedDirPairs.map(([label, p]) => [label, p, realpathWithMissingTail(p)]);
  for (const [label, literalDir, realDir] of realProtectedDirs) {
    for (const candidate of [resolved, realResolved]) {
      if (isInsideOrSame(literalDir, candidate) || isInsideOrSame(realDir, candidate) || isInsideOrSame(candidate, literalDir) || isInsideOrSame(candidate, realDir)) {
        throw new Error(`拒绝把 --out 写入受保护目录或其父级: ${resolved}（受保护: ${label}，真实路径检查含符号链接）`);
      }
    }
  }

  if (!resolved.endsWith('.json') || !realResolved.endsWith('.json')) {
    throw new Error(`--out 必须指向 .json 文件: ${resolved}`);
  }

  const protectedFiles = [
    path.join(auditRoot, 'package.json'),
    path.join(auditRoot, 'package-lock.json'),
    path.join(auditRoot, 'typora-baseline.json'),
    path.join(workspaceRoot, 'package.json'),
    path.join(workspaceRoot, 'package-lock.json'),
    path.join(workspaceRoot, 'typora-baseline.json'),
  ];
  const protectedBaseNames = new Set(['package.json', 'package-lock.json', 'typora-baseline.json']);
  if (protectedBaseNames.has(path.basename(resolved).toLowerCase()) || protectedBaseNames.has(path.basename(realResolved).toLowerCase())) {
    throw new Error(`拒绝覆盖受保护文件名 (${path.basename(resolved)}): ${resolved}（即使传入 --force 也拒绝）`);
  }
  for (const protectedFile of protectedFiles) {
    const realProtectedFile = realpathWithMissingTail(protectedFile);
    if (resolved === protectedFile || realResolved === protectedFile || realResolved === realProtectedFile) {
      throw new Error(`拒绝覆盖受保护文件: ${protectedFile}（即使传入 --force 也拒绝）`);
    }
  }

  const targetExists = fs.existsSync(resolved) || fs.existsSync(realResolved);
  if (targetExists) {
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      throw new Error(`--out 指向的是已存在目录而非文件: ${resolved}`);
    }
    if (options.force !== true) {
      throw new Error(`--out 目标文件已存在，默认拒绝覆盖: ${resolved}（如确认覆盖请显式传 --force）`);
    }
  }
  return realResolved;
}

export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) throw new TypeError('argv 必须是数组');
  const out = { m0bReports: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      out.help = true;
      continue;
    }
    if (arg === '--no-m0b') {
      out.noM0b = true;
      continue;
    }
    if (arg === '--force') {
      out.force = true;
      continue;
    }
    let flag = arg;
    let inlineValue;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) {
      flag = arg.slice(0, eq);
      inlineValue = arg.slice(eq + 1);
    }
    const field = VALUE_FLAGS.get(flag);
    if (!field) {
      throw new Error(`未知参数 '${arg}'\n\n${USAGE}`);
    }
    const value = inlineValue !== undefined ? inlineValue : argv[++i];
    if (value === undefined || (inlineValue === undefined && value.startsWith('--'))) {
      throw new Error(`参数 ${flag} 缺少取值\n\n${USAGE}`);
    }
    if (field === 'm0bReports') out.m0bReports.push(value);
    else out[field] = value;
  }
  return out;
}

export function loadGamePlanInputsForCli(parsed, options = {}) {
  const auditRoot = options.auditRoot ? path.resolve(options.auditRoot) : AUDIT_ROOT;
  const gameId = parsed.gamePlan;
  if (typeof gameId !== 'string' || !KNOWN_GAME_IDS.includes(gameId)) {
    throw new Error(`未知 gameId '${String(gameId)}'，必须属于 KNOWN_GAME_IDS（${KNOWN_GAME_IDS.join(', ')}）`);
  }

  const defaultM0aPath = path.join(auditRoot, 'reports', 'm0a', 'm0a-results.json');
  const m0aPath = parsed.m0aReport ? path.resolve(parsed.m0aReport) : defaultM0aPath;
  if (!fs.existsSync(m0aPath)) {
    const sourceLabel = parsed.m0aReport ? '--m0a-report 指定路径' : '默认 reports/m0a/m0a-results.json';
    throw new Error(`夹具缺失：未找到只读 M0a 报告文件 ${m0aPath}（${sourceLabel}；拒绝在缺少夹具时臆造游戏级计划）`);
  }
  const m0aReport = readJsonFile(m0aPath, 'M0a 报告');

  const m0bPaths = parsed.m0bReports && parsed.m0bReports.length > 0
    ? parsed.m0bReports.map((p) => path.resolve(p))
    : [path.join(auditRoot, 'reports', 'm0b', `runtime-${gameId}.json`)];
  const m0bReports = [];
  for (const p of m0bPaths) {
    if (!fs.existsSync(p)) {
      throw new Error(`夹具缺失：未找到只读 M0b 运行时采样报告文件 ${p}（拒绝在缺少夹具时臆造游戏级计划）`);
    }
    m0bReports.push(readJsonFile(p, 'M0b 报告'));
  }

  const defaultManifestPath = path.join(auditRoot, 'reports', 'compiled-ir', 'manifest.json');
  const explicitManifest = parsed.manifest || parsed.air1Manifest;
  const manifestPath = explicitManifest
    ? path.resolve(explicitManifest)
    : (fs.existsSync(defaultManifestPath) ? defaultManifestPath : null);
  const binaryRefs = [];
  let manifest;
  if (manifestPath) {
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`夹具缺失：未找到模板描述符 manifest 文件 ${manifestPath}（拒绝在缺少夹具时臆造槽位映射）`);
    }
    manifest = readJsonFile(manifestPath, '编译 IR manifest');
    binaryRefs.push(...collectPackageBinaryFiles(manifest, manifestPath, 'manifest'));
  }
  if (parsed.lk2Manifest) {
    const lk2Path = path.resolve(parsed.lk2Manifest);
    if (!fs.existsSync(lk2Path)) {
      throw new Error(`夹具缺失：未找到 lk2-prebake manifest 文件 ${lk2Path}（拒绝在缺少夹具时臆造槽位映射）`);
    }
    const lk2Manifest = readJsonFile(lk2Path, 'lk2-prebake manifest');
    binaryRefs.push(...collectPackageBinaryFiles(lk2Manifest, lk2Path, 'lk2-manifest'));
  }
  for (const ref of binaryRefs) {
    if (!fs.existsSync(ref.absPath)) {
      throw new Error(`夹具缺失：模板描述符 manifest 引用的 AIR1 二进制文件不存在 ${ref.absPath}（${ref.sourceLabel}；拒绝在缺少夹具时静默降级为 M0a 占位 templateId）`);
    }
  }

  const decoded = loadBinaryDescriptors(binaryRefs);
  const templateDescriptors = {};
  for (const [gid, list] of Object.entries(decoded.byGame)) templateDescriptors[gid] = list;
  return {
    gameId,
    m0aReport,
    m0bReports,
    manifest,
    templateDescriptors: Object.keys(templateDescriptors).length > 0 ? templateDescriptors : undefined,
  };
}

function emitPlanResult(result, parsed, io) {
  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  if (parsed.out) {
    const safeOut = validateOutputFilePath(parsed.out, { auditRoot: io.auditRoot, force: parsed.force === true });
    fs.mkdirSync(path.dirname(safeOut), { recursive: true });
    const revalidatedOut = validateOutputFilePath(safeOut, { auditRoot: io.auditRoot, force: parsed.force === true });
    fs.writeFileSync(revalidatedOut, serialized, 'utf8');
    const summaryLine = `[opt-in-planner] 已写出 ${result.report.summary.plannedComponentCount} 个组件（unmapped=${result.report.summary.unmappedSlotCount}）\n`;
    io.stderr(summaryLine);
    return { exitCode: 0, result, outPath: revalidatedOut, serialized };
  }
  io.stdout(serialized);
  return { exitCode: 0, result, serialized };
}

export function runCli(argv, io = {}) {
  const stdout = io.stdout || ((text) => process.stdout.write(text));
  const stderr = io.stderr || ((text) => process.stderr.write(text));
  const auditRoot = io.auditRoot || AUDIT_ROOT;

  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    stdout(`${USAGE}\n`);
    return { exitCode: 0, help: true };
  }

  if (parsed.gamePlan !== undefined) {
    if (parsed.candidates !== undefined) {
      throw new Error('--game-plan 与 --candidates 相互排斥，不能同时使用');
    }
    if (parsed.builtinExample !== undefined) {
      throw new Error('--game-plan 与 --builtin-example 相互排斥，不能同时使用');
    }
    if (parsed.defaultMode !== undefined) {
      throw new Error('--game-plan 与 --mode 相互排斥，不能同时使用（游戏级计划不接收人工 mode 覆盖）');
    }
    if (parsed.noM0b === true) {
      throw new Error('--game-plan 与 --no-m0b 相互排斥，不能同时使用（游戏级计划必须读取只读 M0b 报告）');
    }
    if (parsed.gameId !== undefined && parsed.gameId !== parsed.gamePlan) {
      throw new Error(`--game 参数 '${parsed.gameId}' 与 --game-plan '${parsed.gamePlan}' 冲突`);
    }
    if (!KNOWN_GAME_IDS.includes(parsed.gamePlan)) {
      throw new Error(`未知 gameId '${parsed.gamePlan}'，必须属于 KNOWN_GAME_IDS（${KNOWN_GAME_IDS.join(', ')}）`);
    }
    const gameInputs = loadGamePlanInputsForCli(parsed, { auditRoot });
    const result = planGameOptInConfig(gameInputs, { gameId: parsed.gamePlan });
    validateOptInConfig(result.config);
    return emitPlanResult(result, parsed, { stdout, stderr, auditRoot });
  }

  const loaded = loadInputsForCli(parsed, { auditRoot });
  const targetGame = parsed.gameId || parsed.builtinExample;
  if (targetGame !== undefined && !KNOWN_GAME_IDS.includes(targetGame)) {
    throw new Error(`未知 gameId '${targetGame}'，必须属于 KNOWN_GAME_IDS（${KNOWN_GAME_IDS.join(', ')}）`);
  }
  if (parsed.builtinExample !== undefined && !KNOWN_GAME_IDS.includes(parsed.builtinExample)) {
    throw new Error(`--builtin-example 的游戏 '${parsed.builtinExample}' 不在 KNOWN_GAME_IDS（${KNOWN_GAME_IDS.join(', ')}）中`);
  }

  let input;
  const directDescriptors = manifestHasInlineDescriptors(loaded.manifest);

  let explicitRootGame = false;
  if (parsed.candidates !== undefined) {
    const parsedCandidates = parseCandidatesValue(parsed.candidates, parsed.defaultMode || 'auto');
    const gameId = targetGame || parsedCandidates.gameId || undefined;
    if (parsedCandidates.gameId !== undefined && targetGame !== undefined && parsedCandidates.gameId !== targetGame) {
      throw new Error(`--candidates 的 gameId '${parsedCandidates.gameId}' 与 --game '${targetGame}' 冲突`);
    }
    explicitRootGame = gameId !== undefined;
    input = {
      ...(gameId !== undefined ? { gameId } : {}),
      ...(parsedCandidates.enabledGames ? { enabledGames: parsedCandidates.enabledGames } : {}),
      ...(parsedCandidates.budget ? { budget: parsedCandidates.budget } : {}),
      ...(parsedCandidates.templates ? { templates: parsedCandidates.templates } : {}),
      candidates: parsedCandidates.candidates,
      manifest: loaded.manifest && !directDescriptors ? loaded.manifest : undefined,
      templateDescriptors: mergeTemplateDescriptorSources(
        loaded.templateDescriptors || (directDescriptors ? loaded.manifest : undefined),
        parsedCandidates.extraTemplateDescriptors,
      ),
      m0aReport: loaded.m0aReport,
      m0bReports: loaded.m0bReports,
    };
  } else if (parsed.builtinExample) {
    input = {
      gameId: parsed.builtinExample,
      builtinExample: parsed.builtinExample,
      manifest: directDescriptors ? undefined : loaded.manifest,
      templateDescriptors: directDescriptors
        ? (loaded.templateDescriptors ? loaded.templateDescriptors : loaded.manifest)
        : loaded.templateDescriptors,
      m0aReport: loaded.m0aReport,
      m0bReports: loaded.m0bReports,
    };
  } else {
    throw new Error(`未提供 --candidates 或 --builtin-example，拒绝生成空猜测配置。\n\n${USAGE}`);
  }

  const planOptions = {};
  if (targetGame || (explicitRootGame && input.gameId)) {
    planOptions.gameId = targetGame || input.gameId;
  }
  if (parsed.builtinExample && parsed.candidates === undefined) {
    planOptions.builtinExample = parsed.builtinExample;
  }
  if (parsed.defaultMode && parsed.defaultMode !== 'auto' && input.candidates) {
    input.candidates = input.candidates.map((c) => ({ ...c, mode: c.mode !== undefined ? c.mode : parsed.defaultMode }));
  }

  const result = planOptInConfig(input, planOptions);
  validateOptInConfig(result.config);
  return emitPlanResult(result, parsed, { stdout, stderr, auditRoot });
}

function manifestHasInlineDescriptors(manifest) {
  return Boolean(extractDescriptorsFromJsonManifest(manifest));
}

const invokedAsMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  } catch {
    return false;
  }
})();

if (invokedAsMain) {
  try {
    const outcome = runCli(process.argv.slice(2));
    process.exitCode = outcome.exitCode || 0;
  } catch (err) {
    process.stderr.write(`[opt-in-planner] 错误: ${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
