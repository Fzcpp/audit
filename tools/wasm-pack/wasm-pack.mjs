// wasm brotli 预压缩工具（纯 Node，无第三方依赖）：把内核 wasm 产物
// 预压缩为 .wasm.br 并逐文件验证解压回程与尺寸，产出确定性 JSON 清单。
//
// 用途：web/wx 加载实验（experiments only）。本工具不修改任何运行时加载器，
// 不把 .br 写进既有包布局；产物只是离线实验输入：调用方可把 .wasm.br 交给
// 宿主解压（Web 的 fetch + DecompressionStream('brotli')，或 wx 侧实验解压器），
// 再用清单里的 sha256/尺寸核对解压结果与原始 wasm 一致。
//
// 设计口径：
// - 确定性：固定 brotli 参数（见 DEFAULT_BROTLI_PARAMS）、固定清单字段与排序；
//   清单不含时间戳/绝对路径，使同一输入字节在同一 Node/zlib 下逐字节可复现。
// - 往返验证：每文件压缩后立即 brotliDecompressSync 解压，比对长度与 sha256；
//   任一不一致即 fail-closed（列入 failures，CLI 非零退出，绝不伪造 pass）。
// - wasm 识别：输入必须以 wasm magic `\0asm` 开头；.wasm.br 输出名由规范
//   路径保守派生，拒绝规范化后越出输出目录的路径。
// - 证据层级：L1-static-bytes —— 只证明字节级压缩/解压/尺寸，不证明
//   浏览器或 wx 真机可加载 .br（需后续加载实验单独验证）。

import crypto from 'node:crypto';
import { constants as zlibConstants, brotliCompressSync, brotliDecompressSync } from 'node:zlib';

export const WASM_PACK_SCHEMA = 'audit-wasm-pack/1';
export const EVIDENCE_LEVEL = 'L1-static-bytes';

// 默认 brotli 参数：quality 11 为最高压缩（预压缩场景可离线慢算一次）、
// lgwin 22 为常见上限窗口、sizeHint 显式告知原始长度避免流式猜测。
// 三者都写进清单 params，调用方复现时逐字对齐即可。
export const DEFAULT_BROTLI_PARAMS = Object.freeze({
  quality: 11,
  lgwin: 22,
  mode: zlibConstants.BROTLI_MODE_GENERIC,
  sizeHint: null, // null = 每文件按原始字节长度填充（见 packWasmBuffer）
});

const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d]); // "\0asm"

export function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function isWasmBytes(bytes) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) return false;
  if (bytes.length < WASM_MAGIC.length) return false;
  for (let i = 0; i < WASM_MAGIC.length; i += 1) {
    if (bytes[i] !== WASM_MAGIC[i]) return false;
  }
  return true;
}

export function normalizeBrotliParams(params = {}) {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw new TypeError('brotli 参数必须是对象');
  }
  const quality = params.quality ?? DEFAULT_BROTLI_PARAMS.quality;
  const lgwin = params.lgwin ?? DEFAULT_BROTLI_PARAMS.lgwin;
  const mode = params.mode ?? DEFAULT_BROTLI_PARAMS.mode;
  if (!Number.isInteger(quality) || quality < 0 || quality > 11) {
    throw new RangeError(`brotli quality 必须是 0..11 的整数，收到：${String(quality)}`);
  }
  if (!Number.isInteger(lgwin) || lgwin < 10 || lgwin > 24) {
    throw new RangeError(`brotli lgwin 必须是 10..24 的整数，收到：${String(lgwin)}`);
  }
  if (!Number.isInteger(mode) || ![0, 1, 2].includes(mode)) {
    throw new RangeError(`brotli mode 必须是 0(generic)/1(text)/2(font) 之一，收到：${String(mode)}`);
  }
  return { quality, lgwin, mode };
}

export function brotliOptionsFor(params, inputLength) {
  const p = normalizeBrotliParams(params);
  return {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: p.quality,
      [zlibConstants.BROTLI_PARAM_LGWIN]: p.lgwin,
      [zlibConstants.BROTLI_PARAM_MODE]: p.mode,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: inputLength,
    },
  };
}

export function packWasmBuffer(input, params = {}) {
  if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) {
    throw new TypeError('输入必须是 Buffer/Uint8Array');
  }
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (!isWasmBytes(buf)) {
    throw new Error('输入不是 wasm 字节（缺少 \\0asm magic），拒绝预压缩');
  }
  const normalized = normalizeBrotliParams(params);
  const compressed = brotliCompressSync(buf, brotliOptionsFor(normalized, buf.length));
  return { compressed, params: normalized };
}

export function verifyRoundTrip(original, compressed) {
  if (!Buffer.isBuffer(original)) throw new TypeError('original 必须是 Buffer');
  if (!Buffer.isBuffer(compressed)) throw new TypeError('compressed 必须是 Buffer');
  let decompressed;
  try {
    decompressed = brotliDecompressSync(compressed);
  } catch (err) {
    return { ok: false, code: 'decompress-failed', message: err.message, decompressedBytes: 0 };
  }
  if (decompressed.length !== original.length) {
    return {
      ok: false, code: 'length-mismatch',
      message: `round-trip length mismatch: expected ${original.length}, got ${decompressed.length}`,
      decompressedBytes: decompressed.length,
    };
  }
  const expectedSha = sha256Hex(original);
  const actualSha = sha256Hex(decompressed);
  if (actualSha !== expectedSha) {
    return {
      ok: false, code: 'sha256-mismatch',
      message: `round-trip sha256 mismatch: expected ${expectedSha}, got ${actualSha}`,
      decompressedBytes: decompressed.length,
    };
  }
  return { ok: true, code: 'ok', decompressedBytes: decompressed.length };
}

export function summarizeBytes(originalBytes, compressedBytes) {
  if (!Number.isInteger(originalBytes) || originalBytes < 0) throw new RangeError('originalBytes 必须是非负整数');
  if (!Number.isInteger(compressedBytes) || compressedBytes < 0) throw new RangeError('compressedBytes 必须是非负整数');
  const savedBytes = originalBytes - compressedBytes;
  const ratio = originalBytes === 0 ? 0 : compressedBytes / originalBytes;
  return {
    originalBytes,
    compressedBytes,
    savedBytes,
    ratio: Math.round(ratio * 10000) / 10000,
    savedPercent: Math.round((1 - ratio) * 10000) / 100,
  };
}

// 由输入相对路径派生 .br 相对路径：保留目录与 stem，仅追加 .br。
// 拒绝空段、.. 段、绝对前缀与反斜杠混入（与既有包门路径守卫同口径）。
export function brRelativePath(inputRelPath) {
  if (typeof inputRelPath !== 'string' || inputRelPath.length === 0) {
    throw new TypeError('输入相对路径必须是非空字符串');
  }
  if (inputRelPath.includes('\\')) {
    throw new Error(`输入相对路径不得含反斜杠（请用 / 分隔）：${inputRelPath}`);
  }
  if (inputRelPath.startsWith('/') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(inputRelPath)) {
    throw new Error(`输入相对路径不得为绝对路径或带 scheme：${inputRelPath}`);
  }
  const segments = inputRelPath.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new Error(`输入相对路径含空/./.. 段，拒绝派生输出路径：${inputRelPath}`);
    }
  }
  const base = segments[segments.length - 1];
  if (!base.endsWith('.wasm')) {
    throw new Error(`输入文件名必须以 .wasm 结尾才能派生 .wasm.br：${inputRelPath}`);
  }
  return `${inputRelPath}.br`;
}
