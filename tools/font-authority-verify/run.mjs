import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFontMetricsAuthority } from '../../src/font-authority/index.mjs';
import { FIXTURE_FONTS } from './fixtures.mjs';
import { buildFixtureCases, buildSystemCases, TOLERANCE_PX } from './cases.mjs';
import {
  FontAuthorityHostAdapter,
  verifyCase,
  runSelfCheck,
  summarizeResults,
} from './verify.mjs';

export const TOOL_ID = 'font-authority-verify';
export const TOOL_VERSION = '1.0.0';

export const EXIT_CODES = Object.freeze({
  OK: 0,
  VERIFY_FAILED: 1,
  INPUT_ERROR: 2,
});

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_ROOT = path.resolve(TOOL_DIR, '..', '..');
export const DEFAULT_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');

export const SYSTEM_FONT_CANDIDATES = Object.freeze([
  Object.freeze({
    id: 'system-arial',
    label: 'Arial / Liberation Sans (Latin)',
    paths: Object.freeze([
      'C:/Windows/Fonts/arial.ttf',
      '/System/Library/Fonts/Supplemental/Arial.ttf',
      '/usr/share/fonts/truetype/msttcorefonts/Arial.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
    ]),
    faceIndex: 0,
    fontSizePx: 16,
  }),
  Object.freeze({
    id: 'system-cjk',
    label: 'Microsoft YaHei / SimHei / PingFang / Noto Sans CJK',
    paths: Object.freeze([
      'C:/Windows/Fonts/msyh.ttc',
      'C:/Windows/Fonts/simhei.ttf',
      '/System/Library/Fonts/PingFang.ttc',
      '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    ]),
    faceIndex: 0,
    fontSizePx: 16,
  }),
]);

export const CLI_EXAMPLES = Object.freeze([
  'node tools/font-authority-verify/run.mjs --no-system --json out/font-authority-verify.json',
  'node tools/font-authority-verify/run.mjs --no-system --font <path-to-font.ttf> --json out/font-authority-verify.json',
  'node tools/font-authority-verify/run.mjs --json out/font-authority-verify.json',
  'node tools/font-authority-verify/run.mjs --require-system --json out/font-authority-verify.json',
]);

export const LIMITATIONS = Object.freeze([
  '未验证浏览器像素口径：本工具为纯 Node 离线一致性校验，只读消费 src/font-authority 与 src/text-l1 公开 API（penRun / measureSlotText / TextBundle / buildPenInstancePlan）的度量与笔位同源性；不启动 Chrome/Canvas/DOM，不做黄金像素、ink、inkMass 对拍（像素门属独立工具 text-pixel-gate 等）。',
  '只读消费公开 API，不修改 src/**；GSUB liga 不做的既定语义：routeFor 与 buildPenInstancePlan(strictRoute:true) 必须显式返回 gsub-ligature-sequence reasonCode，L1 快路径按码点逐字计算、不做连字替换（校验器断言不发生连字替换且码点级笔位同源）。',
  '跨字体不自动多 face 回退的既定语义：单 face 缺字走 glyph0 回退（保持同一 fontHash，或以 ADVANCE_MISSING 显式拒绝），不静默切换第二字体。',
  '系统字体为可选输入：未找到时按 FONT_NOT_FOUND skip 并在报告留痕，不代表字体字形视觉正确性验收；--require-system 时缺失按 SYSTEM_FONT_MISSING 诚实拒绝（exit 2）。',
  'tolerance 固定为 <0.01px（不提供放宽开关）；输入缺失（shaper wasm、显式 --font）按既有规则诚实拒绝 exit 2，不写局部报告。',
]);

export const HELP_TEXT = `font-authority-verify ${TOOL_VERSION} — 文字 L1 主度量源与绘制笔位同源一致性校验（纯 Node CLI）

用法:
  node tools/font-authority-verify/run.mjs [options]

说明:
  只读消费 src/font-authority 与 src/text-l1 公开 API，对纯字节夹具字体与可选系统字体
  断言 penRun、measureSlotText、TextBundle 的笔位同源误差 < ${TOLERANCE_PX}px、
  meter/advance/width 一致；非 L1 路径必须显式返回 reasonCode，不得静默给出 L1 错值。
  同时运行内置自检：向校验器注入 pen.x / measure.width / TextBundle.width 漂移及
  静默非 L1 故障，确认校验器确实能判红（先红后绿）。

选项:
  --no-system, --fixtures-only   只用纯字节夹具字体（不探测系统字体）
  --require-system               要求至少探测并测试到一款系统字体，否则按 SYSTEM_FONT_MISSING 拒绝（exit 2）
  --font <path>                  追加显式字体文件输入（可重复；缺失按 FONT_INPUT_MISSING 拒绝 exit 2）
  --json <path>                  写出完整 JSON 报告（自动创建父目录）
  --wasm <path>                  覆盖 shaper wasm 路径（默认 crates/audit-font-shaper/dist/audit_font_shaper.wasm）
  --no-self-check                跳过内置负控自检（正式校验不建议跳过）
  -h, --help                     显示本帮助

退出码 (exit codes):
  ${EXIT_CODES.OK}  全部用例通过且内置自检通过（可选系统字体缺失按 FONT_NOT_FOUND skip，不视为失败）
  ${EXIT_CODES.VERIFY_FAILED}  用例失败、覆盖维度缺失或自检未能检出注入故障
  ${EXIT_CODES.INPUT_ERROR}  参数错误或输入缺失（SHAPER_WASM_MISSING / SHAPER_WASM_INVALID / FONT_INPUT_MISSING / SYSTEM_FONT_MISSING）

CLI 示例:
  node tools/font-authority-verify/run.mjs --no-system --json out/font-authority-verify.json
  node tools/font-authority-verify/run.mjs --no-system --font <path-to-font.ttf> --json out/font-authority-verify.json
  node tools/font-authority-verify/run.mjs --json out/font-authority-verify.json
  node tools/font-authority-verify/run.mjs --require-system --json out/font-authority-verify.json

口径与限制:
  未验证浏览器像素口径：本工具只做纯 Node 离线公开 API 一致性校验，不启动 Chrome/Canvas/DOM，
  不做黄金像素/ink/inkMass 对拍；浏览器像素口径属独立像素门。GSUB liga 不做与跨字体不自动
  多 face 回退为既定语义；系统字体缺失诚实 skip；tolerance 固定 <${TOLERANCE_PX}px。
`;

function takeValue(argv, index, arg, flag) {
  const eq = arg.indexOf('=');
  if (eq >= 0) {
    const value = arg.slice(eq + 1);
    if (!value || value.startsWith('--')) throw new Error(`missing value for ${flag}`);
    return { value, nextIndex: index };
  }
  if (index + 1 >= argv.length) throw new Error(`missing value for ${flag}`);
  const value = argv[index + 1];
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
    throw new Error(`missing value for ${flag}`);
  }
  return { value, nextIndex: index + 1 };
}

export function parseArgs(argv = []) {
  if (!Array.isArray(argv)) throw new TypeError('argv must be an array');
  const config = {
    help: false,
    jsonPath: null,
    noSystem: false,
    requireSystem: false,
    extraFonts: [],
    wasmPath: DEFAULT_WASM_PATH,
    selfCheck: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string' || arg.length === 0) throw new Error('invalid empty argument');
    if (arg === '--help' || arg === '-h') {
      config.help = true;
      continue;
    }
    if (arg === '--no-system' || arg === '--fixtures-only') {
      config.noSystem = true;
      continue;
    }
    if (arg === '--require-system') {
      config.requireSystem = true;
      continue;
    }
    if (arg === '--no-self-check') {
      config.selfCheck = false;
      continue;
    }
    if (arg === '--json' || arg.startsWith('--json=')) {
      const { value, nextIndex } = takeValue(argv, i, arg, '--json');
      config.jsonPath = value;
      i = nextIndex;
      continue;
    }
    if (arg === '--font' || arg.startsWith('--font=')) {
      const { value, nextIndex } = takeValue(argv, i, arg, '--font');
      config.extraFonts.push(value);
      i = nextIndex;
      continue;
    }
    if (arg === '--wasm' || arg.startsWith('--wasm=')) {
      const { value, nextIndex } = takeValue(argv, i, arg, '--wasm');
      config.wasmPath = value;
      i = nextIndex;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return config;
}

function refusal(reasonCode, message) {
  return { ok: false, exitCode: EXIT_CODES.INPUT_ERROR, error: { reasonCode, message } };
}

function loadWasmModule(wasmPath) {
  if (!wasmPath || typeof wasmPath !== 'string') {
    return { ok: false, reasonCode: 'SHAPER_WASM_MISSING', message: 'shaper wasm path not provided' };
  }
  const resolved = path.resolve(wasmPath);
  if (!fs.existsSync(resolved)) {
    return { ok: false, reasonCode: 'SHAPER_WASM_MISSING', message: `shaper wasm missing at ${resolved}` };
  }
  try {
    const bytes = fs.readFileSync(resolved);
    if (!bytes || bytes.byteLength === 0) {
      return { ok: false, reasonCode: 'SHAPER_WASM_MISSING', message: `shaper wasm empty at ${resolved}` };
    }
    const module = new WebAssembly.Module(bytes);
    return { ok: true, module, bytesLength: bytes.byteLength, path: resolved };
  } catch (error) {
    return { ok: false, reasonCode: 'SHAPER_WASM_INVALID', message: `failed to compile shaper wasm at ${resolved}: ${error && error.message ? error.message : String(error)}` };
  }
}

function createAuthority(wasmModule, fontBytes, options = {}) {
  const authority = createFontMetricsAuthority({
    wasmModule,
    fontBytes,
    fontSizePx: options.fontSizePx !== undefined ? options.fontSizePx : 16,
    faceIndex: options.faceIndex !== undefined ? options.faceIndex : 0,
    ...(options.fontKey ? { fontKey: options.fontKey } : {}),
    ...(options.fontKeyId !== undefined ? { fontKeyId: options.fontKeyId } : {}),
  });
  if (!authority || !authority.activeBinding || !authority.authorityId) return null;
  return authority;
}

function buildFixtureAuthorities(wasmModule) {
  const adapters = {};
  const fixtures = [];
  for (const [key, def] of Object.entries(FIXTURE_FONTS)) {
    const bytes = def.build();
    let authority;
    try {
      authority = createAuthority(wasmModule, bytes, {
        fontSizePx: def.fontSizePx,
        faceIndex: def.faceIndex,
        fontKey: def.fontKey,
        fontKeyId: def.fontKeyId,
      });
    } catch (error) {
      return { ok: false, reasonCode: 'FIXTURE_FONT_BIND_FAILED', message: `fixture ${key} threw: ${error && error.message ? error.message : String(error)}` };
    }
    if (!authority) {
      return { ok: false, reasonCode: 'FIXTURE_FONT_BIND_FAILED', message: `fixture ${key} failed to bind to a font face` };
    }
    adapters[key] = new FontAuthorityHostAdapter(authority, { id: def.id, kind: def.kind, label: def.label });
    fixtures.push({
      id: def.id,
      key,
      kind: def.kind,
      label: def.label,
      fontHash: authority.authorityId.fontHash,
      authorityId: authority.authorityId,
      bytesLength: bytes.byteLength,
      fontSizePx: def.fontSizePx,
      faceIndex: def.faceIndex,
    });
  }
  return { ok: true, adapters, fixtures };
}

export function runVerification(config = {}, options = {}) {
  const wasmRes = loadWasmModule(config.wasmPath !== undefined ? config.wasmPath : DEFAULT_WASM_PATH);
  if (!wasmRes.ok) return refusal(wasmRes.reasonCode, wasmRes.message);

  const fixtureRes = buildFixtureAuthorities(wasmRes.module);
  if (!fixtureRes.ok) return refusal(fixtureRes.reasonCode, fixtureRes.message);

  const caseResults = [];
  const fixtureCases = buildFixtureCases();
  for (const caseSpec of fixtureCases) {
    const adapter = fixtureRes.adapters[caseSpec.font];
    if (!adapter) return refusal('FIXTURE_CASE_FONT_MISSING', `fixture case ${caseSpec.id} references unknown font ${caseSpec.font}`);
    caseResults.push(verifyCase(adapter, caseSpec));
  }
  for (const entry of fixtureRes.fixtures) {
    const keyCases = fixtureCases.filter((c) => c.font === entry.key);
    const byId = new Map(caseResults.map((r) => [r.id, r]));
    entry.casesPassed = keyCases.filter((c) => byId.get(c.id) && byId.get(c.id).status === 'passed').length;
    entry.casesFailed = keyCases.length - entry.casesPassed;
  }

  const selfCheck = config.selfCheck !== false
    ? runSelfCheck(fixtureRes.adapters['latin-cjk'])
    : { enabled: false, total: 0, detected: 0, passed: true, negatives: [] };

  const extraFonts = [];
  let extraIndex = 0;
  for (const fontPath of config.extraFonts || []) {
    extraIndex += 1;
    const id = `extra-font-${extraIndex}`;
    const resolved = path.resolve(String(fontPath));
    if (!fs.existsSync(resolved)) {
      return refusal('FONT_INPUT_MISSING', `explicit --font input missing: ${resolved}`);
    }
    let bytes;
    try {
      bytes = fs.readFileSync(resolved);
    } catch (error) {
      return refusal('FONT_INPUT_INVALID', `explicit --font unreadable: ${resolved} (${error && error.message ? error.message : String(error)})`);
    }
    let authority;
    try {
      authority = createAuthority(wasmRes.module, bytes, { fontSizePx: 16, faceIndex: 0 });
    } catch (error) {
      authority = null;
    }
    if (!authority) {
      return refusal('FONT_INPUT_INVALID', `explicit --font failed to bind: ${resolved}`);
    }
    const adapter = new FontAuthorityHostAdapter(authority, { id, kind: 'explicit-font-input', label: resolved });
    const entry = {
      id,
      status: 'tested',
      path: resolved,
      fontHash: authority.authorityId.fontHash,
      faceIndex: 0,
      fontSizePx: 16,
      casesPassed: 0,
      casesFailed: 0,
    };
    for (const baseCase of buildSystemCases()) {
      const caseSpec = { ...baseCase, id: `${id}:${baseCase.id}`, font: id };
      const res = verifyCase(adapter, caseSpec);
      caseResults.push(res);
      if (res.status === 'passed') entry.casesPassed += 1;
      else entry.casesFailed += 1;
    }
    extraFonts.push(entry);
  }

  const systemFonts = [];
  let testedSystemCount = 0;
  const systemCandidates = Array.isArray(options.systemFontCandidates) ? options.systemFontCandidates : SYSTEM_FONT_CANDIDATES;
  if (!config.noSystem) {
    for (const candidate of systemCandidates) {
      const id = candidate.id || 'system-font';
      const label = candidate.label || id;
      const paths = Array.isArray(candidate.paths)
        ? candidate.paths.slice()
        : (typeof candidate.path === 'string' ? [candidate.path] : []);
      const faceIndex = candidate.faceIndex !== undefined ? candidate.faceIndex : 0;
      const fontSizePx = candidate.fontSizePx !== undefined ? candidate.fontSizePx : 16;
      const foundPath = paths.find((p) => {
        try {
          return typeof p === 'string' && p.length > 0 && fs.existsSync(p);
        } catch {
          return false;
        }
      });
      if (!foundPath) {
        systemFonts.push({
          id,
          label,
          status: 'skipped',
          reasonCode: 'FONT_NOT_FOUND',
          searchedPaths: paths,
          faceIndex,
          fontSizePx,
        });
        continue;
      }
      let bytes;
      try {
        bytes = fs.readFileSync(foundPath);
      } catch (error) {
        systemFonts.push({
          id,
          label,
          status: 'skipped',
          reasonCode: 'FONT_LOAD_FAILED',
          path: foundPath,
          searchedPaths: paths,
          message: error && error.message ? error.message : String(error),
          faceIndex,
          fontSizePx,
        });
        continue;
      }
      let authority;
      try {
        authority = createAuthority(wasmRes.module, bytes, { fontSizePx, faceIndex });
      } catch (error) {
        authority = null;
      }
      if (!authority) {
        systemFonts.push({
          id,
          label,
          status: 'skipped',
          reasonCode: 'FONT_LOAD_FAILED',
          path: foundPath,
          searchedPaths: paths,
          message: `font authority bind failed for ${foundPath}`,
          faceIndex,
          fontSizePx,
        });
        continue;
      }
      testedSystemCount += 1;
      const adapter = new FontAuthorityHostAdapter(authority, { id, kind: 'system-font', label });
      const entry = {
        id,
        label,
        status: 'tested',
        path: foundPath,
        fontHash: authority.authorityId.fontHash,
        faceIndex,
        fontSizePx,
        casesPassed: 0,
        casesFailed: 0,
      };
      for (const baseCase of buildSystemCases()) {
        const caseSpec = { ...baseCase, id: `${id}:${baseCase.id}`, font: id };
        const res = verifyCase(adapter, caseSpec);
        caseResults.push(res);
        if (res.status === 'passed') entry.casesPassed += 1;
        else entry.casesFailed += 1;
      }
      systemFonts.push(entry);
    }
  }
  if (config.requireSystem && testedSystemCount === 0) {
    const searched = systemCandidates
      .map((c) => `${c.id || 'system-font'}=${(Array.isArray(c.paths) ? c.paths : [c.path || '']).join('|')}`)
      .join('; ');
    return refusal('SYSTEM_FONT_MISSING', `--require-system set but no system font candidate was found/loaded (${searched || 'no candidates'})`);
  }

  const summary = summarizeResults(caseResults, selfCheck);
  const pass = summary.pass;
  const exitCode = pass ? EXIT_CODES.OK : EXIT_CODES.VERIFY_FAILED;

  const report = {
    tool: TOOL_ID,
    version: TOOL_VERSION,
    mode: 'pure-node',
    verificationScope: 'pure-node-public-api-coherence',
    environmentLabel: '纯 Node 离线一致性校验（公开 API 笔位/度量同源；非浏览器像素口径）',
    browserPixelsVerified: false,
    tolerancePx: TOLERANCE_PX,
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    wasmPath: wasmRes.path,
    wasmByteLength: wasmRes.bytesLength,
    fixtures: fixtureRes.fixtures,
    extraFonts,
    systemFonts,
    cases: caseResults,
    selfCheck,
    summary: { ...summary, pass },
    pass,
    exitCode,
    limitations: [...LIMITATIONS],
    cliExamples: [...CLI_EXAMPLES],
  };
  return { ok: true, exitCode, report };
}

function fmtPx(v) {
  return typeof v === 'number' && Number.isFinite(v) ? (v === 0 ? '0' : String(v)) : 'n/a';
}

export function formatSummary(report) {
  const lines = [];
  lines.push(`[font-authority-verify] ${report.pass ? 'PASS' : 'FAIL'} pass=${report.pass} exitCode=${report.exitCode}`);
  lines.push(`  scope=${report.verificationScope} browserPixelsVerified=${report.browserPixelsVerified} tolerancePx=${report.tolerancePx} (<${report.tolerancePx}px)`);
  lines.push(`  cases=${report.summary.total} passed=${report.summary.passed} failed=${report.summary.failed} skipped=${report.summary.skipped}`);
  lines.push(`  maxPenDeltaPx=${fmtPx(report.summary.maxPenDeltaPx)} maxAdvanceDeltaPx=${fmtPx(report.summary.maxAdvanceDeltaPx)} maxWidthDeltaPx=${fmtPx(report.summary.maxWidthDeltaPx)}`);
  if (report.selfCheck && report.selfCheck.enabled) {
    lines.push(`  selfCheck=${report.selfCheck.passed ? 'PASS' : 'FAIL'} detected=${report.selfCheck.detected}/${report.selfCheck.total}`);
  } else {
    lines.push('  selfCheck=disabled');
  }
  const coverageParts = Object.keys(report.summary.coverage).map((tag) => {
    const c = report.summary.coverage[tag];
    return `${tag}=${c.passed}/${c.total}${c.failed > 0 ? '(FAIL)' : ''}`;
  });
  lines.push(`  coverage: ${coverageParts.join(' ')}`);
  lines.push(`  fixtures=${report.fixtures.length} extraFonts=${report.extraFonts.length} systemFonts=${report.systemFonts.map((e) => `${e.id}:${e.status}${e.reasonCode ? `(${e.reasonCode})` : ''}`).join(',') || 'none'}`);
  for (const c of report.cases) {
    if (c.status !== 'passed') {
      lines.push(`  FAIL ${c.id}: ${c.failures.map((f) => `${f.check}: ${f.message}`).join(' | ')}`);
    }
  }
  if (report.jsonPath) lines.push(`  report: ${report.jsonPath}`);
  lines.push('  note: 纯 Node 公开 API 一致性校验，未验证浏览器像素口径（详见 report.limitations）。');
  return `${lines.join('\n')}\n`;
}

export async function mainCli(argv = [], options = {}) {
  const write = typeof options.write === 'function' ? options.write : (s) => process.stdout.write(s);
  const writeErr = typeof options.writeErr === 'function' ? options.writeErr : (s) => process.stderr.write(s);
  let config;
  try {
    config = parseArgs(argv);
  } catch (error) {
    writeErr(`[font-authority-verify] refuse: INVALID_ARGUMENTS: ${error && error.message ? error.message : String(error)}\n`);
    return EXIT_CODES.INPUT_ERROR;
  }
  if (config.help) {
    write(HELP_TEXT);
    return EXIT_CODES.OK;
  }
  let result;
  try {
    result = runVerification(config, options);
  } catch (error) {
    writeErr(`[font-authority-verify] refuse: VERIFICATION_ERROR: ${error && error.message ? error.message : String(error)}\n`);
    return EXIT_CODES.INPUT_ERROR;
  }
  if (!result.ok) {
    writeErr(`[font-authority-verify] refuse: ${result.error.reasonCode}: ${result.error.message}\n`);
    return result.exitCode;
  }
  const report = result.report;
  if (config.jsonPath) {
    const target = path.resolve(String(config.jsonPath));
    report.jsonPath = target;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    } catch (error) {
      writeErr(`[font-authority-verify] refuse: REPORT_WRITE_FAILED: ${error && error.message ? error.message : String(error)}\n`);
      return EXIT_CODES.INPUT_ERROR;
    }
  }
  write(formatSummary(report));
  return report.exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  mainCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`[font-authority-verify] fatal: ${error && error.stack ? error.stack : String(error)}\n`);
    process.exitCode = EXIT_CODES.INPUT_ERROR;
  });
}
