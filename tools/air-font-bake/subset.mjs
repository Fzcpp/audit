/**
 * air-font-bake subset（fontTools 命令规划与字体再分发策略守卫）。
 *
 * M510 字体调研拍板口径（本模块固化，不做隐式改写）：
 * - 分发/打包只允许 OFL 可安装嵌入字体（OS/2 fsType == 0）；系统字体（如 Microsoft YaHei，
 *   fsType == 0x8 可编辑嵌入）只允许 local-pixel-parity 本地像素对拍模式，且永远标记为不可再分发。
 * - pyftsubset 必须带 --legacy-kern 并保留 hinting（--hinting，无 --no-hinting），输出 raw SFNT
 *   （--no-flavor，不生成 woff/woff2）；名称表仅保留 name IDs 0,1,2,4,6,13,14 且语言不限。
 * - 可变字体（VF）必须先经 fontTools.varLib.instancer 固定轴（如 wght=400）再进入子集化与整形。
 * - 所有命令以 argv 数组形式返回（绝不拼接 shell 字符串）；执行经 runCommand 注入 runner 便于测试。
 * - SFNT OS/2 解析：从 TTF/OTF/TTC 原始字节按精确偏移读取 sxHeight（OS/2 v2+ 偏移 86），
 *   供 FAF1 v2 烘焙把 xHeightUnits 写成真实字体单位而非 0xFFFFFFFF 缺失哨兵。
 */

import { spawnSync } from 'node:child_process';

export const SFNT_TTC_TAG = 0x74746366;
export const SFNT_HEAD_TAG = 0x68656164;
export const SFNT_OS2_TAG = 0x4f532f32;
export const SFNT_HEAD_UNITS_PER_EM_OFFSET = 18;
export const SFNT_OS2_XHEIGHT_VERSION = 2;
export const SFNT_OS2_XHEIGHT_OFFSET = 86;
export const SFNT_OS2_XHEIGHT_MIN_LENGTH = 88;
export const SFNT_OS2_XHEIGHT_MAX_EM_MULTIPLE = 4;

export const DEFAULT_PYTHON = 'python';
export const PYTHON_ENV_KEYS = Object.freeze(['FONTTOOLS_PYTHON', 'PYTHON']);
export const SUBSET_NAME_IDS = '0,1,2,4,6,13,14';
export const SUBSET_NAME_LANGUAGES = '*';
export const DEFAULT_SUBSET_DROP_TABLES = Object.freeze(['DSIG', 'vhea', 'vmtx']);
export const SUBSET_REQUIRED_FLAGS = Object.freeze([
  '--no-flavor',
  '--hinting',
  '--legacy-kern',
  '--notdef-glyph',
  '--name-IDs=0,1,2,4,6,13,14',
  '--name-languages=*',
]);
export const FONT_MODES = Object.freeze({
  DISTRIBUTION: 'distribution',
  LOCAL_PIXEL_PARITY: 'local-pixel-parity',
});
export const FONT_POLICY_ERROR = Object.freeze({
  INVALID_FS_TYPE: 'invalid-fs-type',
  UNKNOWN_MODE: 'unknown-mode',
  NON_OFL_REDISTRIBUTION: 'non-ofl-redistribution',
});
export const FONTTOOLS_SELFTEST_SCRIPT = 'import fontTools; from fontTools import version; assert version, "fontTools version missing"; print(version)';

export class FontPolicyError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'FontPolicyError';
    this.code = code;
    this.errorCode = code;
    for (const [key, value] of Object.entries(details)) {
      if (key !== 'name' && key !== 'message') this[key] = value;
    }
  }
}

function requirePath(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function resolvePythonArg(python) {
  if (python === undefined || python === null) return resolveFontToolsPython();
  if (typeof python !== 'string' || python.trim().length === 0) {
    throw new TypeError('python must be a non-empty string');
  }
  return python.trim();
}

/** 解析 fontTools 所在 Python 解释器：FONTTOOLS_PYTHON || PYTHON || 'python'。 */
export function resolveFontToolsPython(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  for (const key of PYTHON_ENV_KEYS) {
    const raw = source[key];
    if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  }
  return DEFAULT_PYTHON;
}

function normalizeDropTables(dropTables) {
  if (dropTables === undefined || dropTables === null) return [...DEFAULT_SUBSET_DROP_TABLES];
  const parts = Array.isArray(dropTables)
    ? dropTables
    : (dropTables instanceof Set ? Array.from(dropTables) : String(dropTables).split(','));
  const out = [];
  for (const part of parts) {
    if (typeof part !== 'string') {
      throw new TypeError('dropTables entries must be table tag strings');
    }
    const tag = part.trim();
    if (tag.length === 0) continue;
    if (!/^[A-Za-z0-9_]{1,8}$/.test(tag)) {
      throw new TypeError(`invalid OpenType table tag in dropTables: "${part}"`);
    }
    out.push(tag);
  }
  return out;
}

function normalizeFontNumber(fontNumber) {
  if (fontNumber === undefined || fontNumber === null) return null;
  const n = Number(fontNumber);
  if (!Number.isInteger(n) || n < 0) {
    throw new RangeError(`fontNumber must be a non-negative integer, got ${String(fontNumber)}`);
  }
  return n;
}

/**
 * 构建 pyftsubset argv 数组。
 *
 * 返回形如：
 *   [python, '-m', 'fontTools.subset', fontPath, ('--font-number=N'), '--no-flavor', '--hinting',
 *    '--legacy-kern', '--notdef-glyph', '--name-IDs=0,1,2,4,6,13,14', '--name-languages=*',
 *    '--drop-tables+=DSIG,vhea,vmtx', '--text-file=<textFilePath>', '--output-file=<outputPath>']
 */
export function buildSubsetCommand(params = {}) {
  const opts = params && typeof params === 'object' ? params : {};
  const python = resolvePythonArg(opts.python);
  const fontPath = requirePath(opts.fontPath, 'fontPath');
  const textFilePath = requirePath(opts.textFilePath, 'textFilePath');
  const outputPath = requirePath(opts.outputPath, 'outputPath');
  const dropTables = normalizeDropTables(opts.dropTables);
  const fontNumber = normalizeFontNumber(opts.fontNumber);

  const argv = [python, '-m', 'fontTools.subset', fontPath];
  if (fontNumber !== null) argv.push(`--font-number=${fontNumber}`);
  argv.push(
    '--no-flavor',
    '--hinting',
    '--legacy-kern',
    '--notdef-glyph',
    `--name-IDs=${SUBSET_NAME_IDS}`,
    `--name-languages=${SUBSET_NAME_LANGUAGES}`,
  );
  if (dropTables.length > 0) argv.push(`--drop-tables+=${dropTables.join(',')}`);
  argv.push(`--text-file=${textFilePath}`, `--output-file=${outputPath}`);
  return argv;
}

function normalizeWght(wght) {
  if (typeof wght === 'number') {
    if (!Number.isFinite(wght)) throw new TypeError(`wght must be a finite number, got ${String(wght)}`);
    return String(wght);
  }
  if (typeof wght === 'string') {
    const trimmed = wght.trim();
    if (trimmed.length === 0 || /\s/.test(trimmed)) {
      throw new TypeError(`wght must be a non-empty axis value without whitespace, got "${wght}"`);
    }
    return trimmed;
  }
  throw new TypeError('wght is required and must be a finite number or axis value string');
}

/**
 * 构建 fontTools.varLib.instancer argv 数组（在子集化之前固定可变字体轴）：
 *   [python, '-m', 'fontTools.varLib.instancer', fontPath, 'wght=<wght>', '--output=<outputPath>']
 */
export function buildInstancerCommand(params = {}) {
  const opts = params && typeof params === 'object' ? params : {};
  const python = resolvePythonArg(opts.python);
  const fontPath = requirePath(opts.fontPath, 'fontPath');
  const outputPath = requirePath(opts.outputPath, 'outputPath');
  const wght = normalizeWght(opts.wght);
  return [python, '-m', 'fontTools.varLib.instancer', fontPath, `wght=${wght}`, `--output=${outputPath}`];
}

/** 构建 fontTools 可用性自检 argv（import fontTools 并断言 version 可读）。 */
export function buildSelftestCommand(params = {}) {
  const opts = params && typeof params === 'object' ? params : {};
  const python = resolvePythonArg(opts.python);
  return [python, '-c', FONTTOOLS_SELFTEST_SCRIPT];
}

function defaultCommandRunner(argv, options = {}) {
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd: options.cwd,
    env: options.env || process.env,
    input: options.input,
    timeout: options.timeoutMs,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error || null,
  };
}

function normalizeRunResult(command, raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  let error = null;
  if (value.error instanceof Error) error = value.error;
  else if (value.error) error = new Error(String(value.error));
  let exitCode = null;
  if (typeof value.exitCode === 'number') exitCode = value.exitCode;
  else if (typeof value.status === 'number') exitCode = value.status;
  else if (typeof value.code === 'number') exitCode = value.code;
  const ok = error
    ? false
    : (exitCode === 0 || (exitCode === null && value.ok === true));
  return {
    command: [...command],
    ok,
    exitCode,
    signal: value.signal === undefined ? null : value.signal,
    stdout: typeof value.stdout === 'string' ? value.stdout : (value.stdout == null ? '' : String(value.stdout)),
    stderr: typeof value.stderr === 'string' ? value.stderr : (value.stderr == null ? '' : String(value.stderr)),
    error,
  };
}

/**
 * 执行 argv 命令（shell:false）。options.runner 可注入同步/异步假 runner：(argv, context) => result。
 * result 可为 { status|exitCode, stdout, stderr, signal, error } 或 Promise；返回值规范化为
 * { command, ok, exitCode, signal, stdout, stderr, error }。
 */
export function runCommand(command, options = {}) {
  if (!Array.isArray(command) || command.length === 0
    || command.some((part) => typeof part !== 'string' || part.length === 0)) {
    throw new TypeError('runCommand requires a non-empty argv array of non-empty strings');
  }
  const opts = options && typeof options === 'object' ? options : {};
  const runner = typeof opts.runner === 'function' ? opts.runner : defaultCommandRunner;
  const argv = [...command];
  let raw;
  try {
    raw = runner(argv, {
      cwd: opts.cwd,
      env: opts.env,
      timeoutMs: opts.timeoutMs,
      input: opts.input,
    });
  } catch (err) {
    return normalizeRunResult(command, { status: null, error: err });
  }
  if (raw && typeof raw.then === 'function') {
    return raw.then(
      (resolved) => normalizeRunResult(command, resolved),
      (err) => normalizeRunResult(command, { status: null, error: err }),
    );
  }
  return normalizeRunResult(command, raw);
}

/** 把 mode 归一化为 'distribution' | 'local-pixel-parity'；未知返回 null。 */
export function normalizeFontMode(mode) {
  if (mode === undefined || mode === null) return null;
  const s = String(mode).trim().toLowerCase();
  if (s === 'distribution' || s === 'redistribute' || s === 'package' || s === 'bundled') {
    return FONT_MODES.DISTRIBUTION;
  }
  if (s === 'local-pixel-parity' || s === 'local-pixel-parity-only' || s === 'local' || s === 'pixel-parity' || s === 'local-only') {
    return FONT_MODES.LOCAL_PIXEL_PARITY;
  }
  return null;
}

export function fsTypeFlags(fsType) {
  return {
    restrictedLicense: (fsType & 0x0002) !== 0,
    previewAndPrint: (fsType & 0x0004) !== 0,
    editable: (fsType & 0x0008) !== 0,
    noSubsetting: (fsType & 0x0100) !== 0,
    bitmapOnly: (fsType & 0x0200) !== 0,
  };
}

export function isOflRedistributableFsType(fsType) {
  return Number.isInteger(fsType) && fsType === 0;
}

function normalizeFsType(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^0x[0-9a-f]+$/i.test(trimmed)) return Number.parseInt(trimmed.slice(2), 16);
    if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  }
  return NaN;
}

/**
 * 字体再分发策略守卫（M510）：
 * - distribution 模式：仅 fsType === 0（OFL/installable embedding）放行且 redistributable=true；
 *   其它任何 fsType（含 0x8 可编辑嵌入的系统字体）抛结构化 FontPolicyError（code='non-ofl-redistribution'）。
 * - local-pixel-parity 模式：任意合法 fsType 放行，但恒 redistributable=false / bundleAllowed=false。
 */
export function checkFontRedistribution(input = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const fsType = normalizeFsType(opts.fsType);
  if (!Number.isInteger(fsType) || fsType < 0 || fsType > 0xffff) {
    throw new FontPolicyError(
      `fsType must be a 16-bit unsigned integer, got ${String(opts.fsType)}`,
      FONT_POLICY_ERROR.INVALID_FS_TYPE,
      { fsType: opts.fsType === undefined ? null : opts.fsType, mode: opts.mode === undefined ? null : opts.mode },
    );
  }
  const mode = normalizeFontMode(opts.mode);
  if (mode === null) {
    throw new FontPolicyError(
      `unknown font redistribution mode "${String(opts.mode)}" (expected 'distribution' or 'local-pixel-parity')`,
      FONT_POLICY_ERROR.UNKNOWN_MODE,
      { fsType, mode: opts.mode === undefined ? null : opts.mode },
    );
  }
  const fsTypeHex = `0x${fsType.toString(16).padStart(4, '0')}`;
  const flags = fsTypeFlags(fsType);
  if (mode === FONT_MODES.DISTRIBUTION) {
    if (fsType !== 0) {
      throw new FontPolicyError(
        `fsType ${fsTypeHex} is not OFL/installable embedding (fsType=0); refusing redistribution package`,
        FONT_POLICY_ERROR.NON_OFL_REDISTRIBUTION,
        { fsType, fsTypeHex, mode, redistributable: false, bundleAllowed: false, flags },
      );
    }
    return {
      ok: true,
      allowed: true,
      mode,
      fsType,
      fsTypeHex,
      redistributable: true,
      bundleAllowed: true,
      code: 'ok',
      reason: 'ofl-installable-embedding',
      flags,
    };
  }
  return {
    ok: true,
    allowed: true,
    mode,
    fsType,
    fsTypeHex,
    redistributable: false,
    bundleAllowed: false,
    nonRedistributable: true,
    code: 'ok',
    reason: 'local-pixel-parity-non-redistributable',
    flags,
  };
}

function asSfntBytes(fontBytes) {
  if (fontBytes instanceof Uint8Array) return fontBytes;
  if (fontBytes instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && fontBytes instanceof SharedArrayBuffer)) {
    return new Uint8Array(fontBytes);
  }
  if (ArrayBuffer.isView(fontBytes)) {
    return new Uint8Array(fontBytes.buffer, fontBytes.byteOffset, fontBytes.byteLength);
  }
  throw new TypeError('fontBytes must be a Uint8Array, ArrayBuffer, or ArrayBufferView');
}

function normalizeSfntFaceIndex(faceIndex) {
  if (faceIndex === undefined || faceIndex === null) return 0;
  const n = Number(faceIndex);
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) {
    throw new RangeError(`faceIndex must be a u32 integer, got ${String(faceIndex)}`);
  }
  return n;
}

function resolveSfntFaceOffset(dv, faceIndex) {
  if (dv.byteLength < 12) return null;
  if (dv.getUint32(0, false) !== SFNT_TTC_TAG) return faceIndex === 0 ? 0 : null;
  const numFonts = dv.getUint32(8, false);
  if (faceIndex >= numFonts) return null;
  const offsetPos = 12 + faceIndex * 4;
  if (offsetPos + 4 > dv.byteLength) return null;
  return dv.getUint32(offsetPos, false);
}

function findSfntTable(dv, faceOffset, tag) {
  if (faceOffset + 12 > dv.byteLength) return null;
  const numTables = dv.getUint16(faceOffset + 4, false);
  const directoryEnd = faceOffset + 12 + numTables * 16;
  if (numTables === 0 || directoryEnd > dv.byteLength) return null;
  for (let i = 0; i < numTables; i += 1) {
    const record = faceOffset + 12 + i * 16;
    if (dv.getUint32(record, false) !== tag) continue;
    const offset = dv.getUint32(record + 8, false);
    const length = dv.getUint32(record + 12, false);
    if (offset + length > dv.byteLength) return null;
    return { offset, length };
  }
  return null;
}

function resolveSfntUnitsPerEm(dv, faceOffset, explicit) {
  if (explicit !== undefined && explicit !== null) {
    const n = Number(explicit);
    if (!Number.isFinite(n) || n <= 0) {
      throw new RangeError(`unitsPerEm must be a positive finite number, got ${String(explicit)}`);
    }
    return n;
  }
  const head = findSfntTable(dv, faceOffset, SFNT_HEAD_TAG);
  if (head === null || head.length < SFNT_HEAD_UNITS_PER_EM_OFFSET + 2) return null;
  const upem = dv.getUint16(head.offset + SFNT_HEAD_UNITS_PER_EM_OFFSET, false);
  return upem > 0 ? upem : null;
}

/**
 * 从原始 SFNT 字节（TTF/OTF 单字体或 TTC 集合）读取 OS/2 sxHeight（x-height 字体单位）。
 *
 * 布局（精确字节偏移）：
 * - TTC：byte 0 tag 'ttcf'，byte 8 u32 numFonts，byte 12 起 numFonts 个 u32 face offset；
 *   单字体：face offset = 0（非 0 faceIndex 直接判缺失）。
 * - SFNT 表目录：face offset + 4 u16 numTables，+12 起每项 16 字节
 *   （tag 4B + checkSum u32 + offset u32 + length u32），按 tag === 'OS/2' 定位表。
 * - OS/2：表头 u16 version；仅 version >= 2 且 length >= 88 才有 sxHeight，
 *   位于表内偏移 86 的 int16 BE（v1 表长 86 不含该字段，绝不越界误读）。
 *
 * 失败即关闭：字节不可解析、face 越界、OS/2 缺失/过短/版本 < 2、sxHeight <= 0、
 * 或 sxHeight >= unitsPerEm * 4（明显异常值）一律返回 null，由调用方保持 FAF1 v2
 * 的 0xFFFFFFFF 缺失哨兵，绝不猜测 0.5em 之类占位值。
 *
 * options.unitsPerEm 缺省时从 head 表（偏移 18 u16）读取；两者都不可得则返回 null。
 */
export function readSfntXHeightUnits(fontBytes, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const bytes = asSfntBytes(fontBytes);
  const faceIndex = normalizeSfntFaceIndex(opts.faceIndex);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const faceOffset = resolveSfntFaceOffset(dv, faceIndex);
  if (faceOffset === null) return null;
  const os2 = findSfntTable(dv, faceOffset, SFNT_OS2_TAG);
  if (os2 === null || os2.length < SFNT_OS2_XHEIGHT_MIN_LENGTH) return null;
  const version = dv.getUint16(os2.offset, false);
  if (version < SFNT_OS2_XHEIGHT_VERSION) return null;
  const sxHeight = dv.getInt16(os2.offset + SFNT_OS2_XHEIGHT_OFFSET, false);
  if (sxHeight <= 0) return null;
  const unitsPerEm = resolveSfntUnitsPerEm(dv, faceOffset, opts.unitsPerEm);
  if (unitsPerEm === null) return null;
  if (sxHeight >= unitsPerEm * SFNT_OS2_XHEIGHT_MAX_EM_MULTIPLE) return null;
  return sxHeight;
}

export default buildSubsetCommand;
