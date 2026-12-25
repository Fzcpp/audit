import fs from 'node:fs';
import { inflateRawSync } from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_FIXED_SIZE = 22;
const MAX_COMMENT_SIZE = 0xffff;

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const DOS_ATTR_DIRECTORY = 0x10;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer, start = 0, end = buffer.length) {
  let crc = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export class ZipPackageError extends Error {
  constructor(message, code = 'INVALID_ZIP', details = {}) {
    super(message);
    this.name = 'ZipPackageError';
    this.code = code;
    Object.assign(this, details);
  }
}

function assertRange(buffer, offset, length, label) {
  if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 0 || offset + length > buffer.length) {
    throw new ZipPackageError(`${label} 越界：offset=${offset}, length=${length}, archiveBytes=${buffer.length}`);
  }
}

function toSafeNumber(value, label) {
  const n = typeof value === 'bigint' ? value : BigInt(value);
  if (n < 0n || n > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ZipPackageError(`${label} 超出安全整数范围：${n}`);
  }
  return Number(n);
}

export function normalizeZipEntryName(rawName) {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw new ZipPackageError('ZIP 内存在空 entry 文件名');
  }
  if (rawName.includes('\0')) {
    throw new ZipPackageError(`ZIP entry 文件名含 NUL 字符：${JSON.stringify(rawName)}`);
  }
  if (/[\x01-\x1f\x7f]/.test(rawName)) {
    throw new ZipPackageError(`ZIP entry 文件名含控制字符：${JSON.stringify(rawName)}`);
  }
  const slashed = rawName.replace(/\\/g, '/');
  const isDirMarker = slashed.endsWith('/');
  if (slashed.startsWith('/') || slashed.startsWith('//')) {
    throw new ZipPackageError(`ZIP entry 禁止绝对路径/UNC 路径（Zip Slip 防护）：${rawName}`);
  }
  if (/^[A-Za-z]:/.test(slashed)) {
    throw new ZipPackageError(`ZIP entry 禁止 Windows 盘符绝对路径（Zip Slip 防护）：${rawName}`);
  }
  const rawSegments = slashed.split('/');
  for (const seg of rawSegments) {
    if (seg === '..') {
      throw new ZipPackageError(`ZIP entry 禁止包含 .. 路径穿越段（Zip Slip 防护）：${rawName}`);
    }
  }
  const cleanSegments = rawSegments.filter((seg) => seg !== '' && seg !== '.');
  if (cleanSegments.some((seg) => seg === '..')) {
    throw new ZipPackageError(`ZIP entry 规范化后仍含 ..：${rawName}`);
  }
  const normalized = cleanSegments.join('/');
  if (!normalized) {
    if (isDirMarker || rawSegments.every((seg) => seg === '' || seg === '.')) return { path: null, isDirectory: true };
    throw new ZipPackageError(`ZIP entry 文件名为空或仅指向当前目录：${rawName}`);
  }
  for (const seg of cleanSegments) {
    if (seg.endsWith(' ') || seg.endsWith('.')) {
      throw new ZipPackageError(`ZIP entry 段含 Windows 不安全的尾随空格/点：${rawName}`);
    }
  }
  return { path: normalized, isDirectory: isDirMarker };
}

function decodeEntryName(rawBytes, flags) {
  if (flags & 0x0800) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
    } catch {
      throw new ZipPackageError('ZIP entry 文件名声明 UTF-8 但包含非法 UTF-8 字节');
    }
  }
  for (let i = 0; i < rawBytes.length; i += 1) {
    if (rawBytes[i] > 0x7f) {
      throw new ZipPackageError('ZIP entry 文件名含非 ASCII 字节但未设置 UTF-8 标志位（bit 11），拒绝猜测旧代码页编码以免路径误判');
    }
  }
  return rawBytes.toString('latin1');
}

function parseZip64Extra(extraBuffer, needs) {
  let pos = 0;
  while (pos + 4 <= extraBuffer.length) {
    const headerId = extraBuffer.readUInt16LE(pos);
    const dataSize = extraBuffer.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + dataSize > extraBuffer.length) {
      throw new ZipPackageError('ZIP extra field 长度越界');
    }
    if (headerId === 0x0001) {
      const data = extraBuffer.subarray(pos, pos + dataSize);
      let cursor = 0;
      const readU64 = (label) => {
        if (cursor + 8 > data.length) throw new ZipPackageError(`ZIP64 extra field 缺少字段：${label}`);
        const v = data.readBigUInt64LE(cursor);
        cursor += 8;
        return toSafeNumber(v, label);
      };
      const result = {};
      if (needs.uncompressedSize) result.uncompressedSize = readU64('uncompressedSize');
      if (needs.compressedSize) result.compressedSize = readU64('compressedSize');
      if (needs.localHeaderOffset) result.localHeaderOffset = readU64('localHeaderOffset');
      if (needs.diskStart) {
        if (cursor + 4 > data.length) throw new ZipPackageError('ZIP64 extra field 缺少字段：diskStart');
        result.diskStart = toSafeNumber(data.readUInt32LE(cursor), 'diskStart');
        cursor += 4;
      }
      return result;
    }
    pos += dataSize;
  }
  if (needs.uncompressedSize || needs.compressedSize || needs.localHeaderOffset || needs.diskStart) {
    throw new ZipPackageError('ZIP64 entry 缺少必需的 0x0001 extra field');
  }
  return {};
}

function findEocd(buffer) {
  if (buffer.length < EOCD_FIXED_SIZE) {
    throw new ZipPackageError(`不是有效的 ZIP 文件（仅 ${buffer.length} 字节，小于 EOCD 最小 22 字节）`);
  }
  const minOffset = Math.max(0, buffer.length - EOCD_FIXED_SIZE - MAX_COMMENT_SIZE);
  const candidates = [];
  for (let i = buffer.length - EOCD_FIXED_SIZE; i >= minOffset; i -= 1) {
    if (buffer.readUInt32LE(i) !== EOCD_SIGNATURE) continue;
    const commentLength = buffer.readUInt16LE(i + 20);
    if (i + EOCD_FIXED_SIZE + commentLength !== buffer.length) continue;
    candidates.push(i);
  }
  if (candidates.length === 0) {
    throw new ZipPackageError('找不到合法的 ZIP End of Central Directory (EOCD) 记录（文件截断、注释内含伪造 EOCD 或尾部有多余数据）');
  }
  // Candidates are scanned newest-first. A forged EOCD embedded in the archive
  // comment also satisfies i + 22 + commentLength == buffer.length, so validate
  // each candidate's central directory and prefer the earliest valid one: the
  // real EOCD always precedes its comment, while a comment-embedded forgery
  // points its central directory into the comment region itself.
  const valid = candidates.filter((i) => isValidEocdCandidate(buffer, i));
  if (valid.length === 0) {
    throw new ZipPackageError('找不到合法的 ZIP End of Central Directory (EOCD) 记录（文件截断、注释内含伪造 EOCD 或尾部有多余数据）');
  }
  const chosen = Math.min(...valid);
  if (chosen !== Math.max(...valid)) {
    throw new ZipPackageError('ZIP 存在多个合法 EOCD 候选（疑似注释内伪造 EOCD 劫持中央目录），拒绝解析以防隐藏文件逃逸包体统计');
  }
  return chosen;
}

function isValidEocdCandidate(buffer, i) {
  const totalEntries = buffer.readUInt16LE(i + 10);
  const cdSize = buffer.readUInt32LE(i + 12);
  const cdOffset = buffer.readUInt32LE(i + 16);
  if (cdOffset !== 0xffffffff && cdSize !== 0xffffffff && cdOffset + cdSize !== i) return false;
  if (totalEntries !== 0xffff && totalEntries > 0 && cdOffset + 4 <= buffer.length) {
    if (buffer.readUInt32LE(cdOffset) !== CENTRAL_SIGNATURE) return false;
  }
  return true;
}

function readDirectoryMeta(buffer, eocdOffset) {
  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  const commentLength = buffer.readUInt16LE(eocdOffset + 20);
  const comment = buffer.subarray(eocdOffset + 22, eocdOffset + 22 + commentLength).toString('utf8');

  const needsZip64 = totalEntries === 0xffff
    || entriesOnDisk === 0xffff
    || cdSize === 0xffffffff
    || cdOffset === 0xffffffff
    || diskNumber === 0xffff
    || cdStartDisk === 0xffff;

  if (!needsZip64) {
    if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
      throw new ZipPackageError('不支持多磁盘分卷 ZIP 压缩包');
    }
    return { totalEntries, cdSize, cdOffset, comment, zip64: false };
  }

  if (eocdOffset < 20 || buffer.readUInt32LE(eocdOffset - 20) !== ZIP64_LOCATOR_SIGNATURE) {
    throw new ZipPackageError('ZIP64 EOCD locator 缺失');
  }
  const locatorDisk = buffer.readUInt32LE(eocdOffset - 16);
  const zip64EocdOffset = toSafeNumber(buffer.readBigUInt64LE(eocdOffset - 12), 'zip64EocdOffset');
  const totalDisks = buffer.readUInt32LE(eocdOffset - 4);
  if (locatorDisk !== 0 || totalDisks !== 1) {
    throw new ZipPackageError('不支持多磁盘分卷 ZIP64 压缩包');
  }
  assertRange(buffer, zip64EocdOffset, 56, 'ZIP64 EOCD');
  if (buffer.readUInt32LE(zip64EocdOffset) !== ZIP64_EOCD_SIGNATURE) {
    throw new ZipPackageError('ZIP64 EOCD 签名错误');
  }
  const zip64Disk = buffer.readUInt32LE(zip64EocdOffset + 16);
  const zip64CdDisk = buffer.readUInt32LE(zip64EocdOffset + 20);
  const z64EntriesOnDisk = toSafeNumber(buffer.readBigUInt64LE(zip64EocdOffset + 24), 'zip64EntriesOnDisk');
  const z64TotalEntries = toSafeNumber(buffer.readBigUInt64LE(zip64EocdOffset + 32), 'zip64TotalEntries');
  const z64CdSize = toSafeNumber(buffer.readBigUInt64LE(zip64EocdOffset + 40), 'zip64CdSize');
  const z64CdOffset = toSafeNumber(buffer.readBigUInt64LE(zip64EocdOffset + 48), 'zip64CdOffset');
  if (zip64Disk !== 0 || zip64CdDisk !== 0 || z64EntriesOnDisk !== z64TotalEntries) {
    throw new ZipPackageError('不支持多磁盘分卷 ZIP64 压缩包（磁盘号非 0 或条目数不一致）');
  }
  if (z64CdOffset + z64CdSize > zip64EocdOffset) {
    throw new ZipPackageError('ZIP64 中央目录范围与 ZIP64 EOCD 重叠或越界');
  }
  return { totalEntries: z64TotalEntries, cdSize: z64CdSize, cdOffset: z64CdOffset, comment, zip64: true };
}

export function parseZipArchive(input) {
  const buffer = Buffer.isBuffer(input) ? input : fs.readFileSync(input);
  const eocdOffset = findEocd(buffer);
  const { totalEntries, cdSize, cdOffset, comment, zip64 } = readDirectoryMeta(buffer, eocdOffset);

  const centralEndLimit = zip64 ? cdOffset + cdSize : eocdOffset;
  if (cdOffset + cdSize > centralEndLimit || cdOffset + cdSize > buffer.length) {
    throw new ZipPackageError(`中央目录越界：cdOffset=${cdOffset}, cdSize=${cdSize}, archiveBytes=${buffer.length}`);
  }

  const files = [];
  const symlinkEntries = [];
  const seenPaths = new Set();
  let cursor = cdOffset;
  let compressedBytes = 0;
  let uncompressedBytes = 0;

  for (let index = 0; index < totalEntries; index += 1) {
    assertRange(buffer, cursor, 46, `中央目录第 ${index} 项固定头`);
    if (buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new ZipPackageError(`中央目录第 ${index} 项签名错误（offset=${cursor}）`);
    }
    const versionMadeBy = buffer.readUInt16LE(cursor + 4);
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    let compressedSize = buffer.readUInt32LE(cursor + 20);
    let uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const fileNameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const entryCommentLength = buffer.readUInt16LE(cursor + 32);
    let diskStart = buffer.readUInt16LE(cursor + 34);
    const externalAttrs = buffer.readUInt32LE(cursor + 38);
    let localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const recordLength = 46 + fileNameLength + extraLength + entryCommentLength;
    assertRange(buffer, cursor, recordLength, `中央目录第 ${index} 项完整记录`);
    if (cursor + recordLength > cdOffset + cdSize) {
      throw new ZipPackageError(`中央目录第 ${index} 项超出中央目录声明范围`);
    }

    const rawNameBytes = buffer.subarray(cursor + 46, cursor + 46 + fileNameLength);
    const rawName = decodeEntryName(rawNameBytes, flags);

    if (flags & 0x0001 || flags & 0x0040) {
      throw new ZipPackageError(`不支持加密的 ZIP entry：${rawName}`);
    }
    if (method !== 0 && method !== 8) {
      throw new ZipPackageError(`ZIP entry 使用不支持的压缩方式 method=${method}（仅支持 0=stored, 8=deflate）：${rawName}`);
    }

    const extra = buffer.subarray(cursor + 46 + fileNameLength, cursor + 46 + fileNameLength + extraLength);
    const needs = {
      uncompressedSize: uncompressedSize === 0xffffffff,
      compressedSize: compressedSize === 0xffffffff,
      localHeaderOffset: localHeaderOffset === 0xffffffff,
      diskStart: diskStart === 0xffff,
    };
    if (needs.uncompressedSize || needs.compressedSize || needs.localHeaderOffset || needs.diskStart) {
      const z64 = parseZip64Extra(extra, needs);
      if (needs.uncompressedSize) uncompressedSize = z64.uncompressedSize;
      if (needs.compressedSize) compressedSize = z64.compressedSize;
      if (needs.localHeaderOffset) localHeaderOffset = z64.localHeaderOffset;
      if (needs.diskStart) diskStart = z64.diskStart;
    }
    if (diskStart !== 0) {
      throw new ZipPackageError(`ZIP entry 位于非零分卷 diskStart=${diskStart}（不支持多磁盘包）：${rawName}`);
    }

    const hostOs = (versionMadeBy >>> 8) & 0xff;
    const { path: normalizedPath, isDirectory: dirMarker } = normalizeZipEntryName(rawName);
    const highModeWord = (externalAttrs >>> 16) & 0xffff;
    // S_IFMT 位段（0xF000）高于普通权限位（≤0x0FFF），因此无论 hostOs 是否为 Unix(3)，
    // 只要高 16 位声明了文件类型位（如 Python 在 Windows 下也会写 0o40755<<16 的目录项）就应一致处理。
    const modeType = highModeWord & S_IFMT;
    const hasDosDirAttr = (externalAttrs & DOS_ATTR_DIRECTORY) !== 0;

    // 目录归属以文件名尾斜杠 '/' 为主（兼容 Python zipfile 在 Windows 上 create_system=0、externalAttrs 高 16 位为 0 或权限位的目录项）。
    // normalizedPath === null 对应 './' 等指向包根目录的空目录条目。
    const isDirectory = dirMarker || normalizedPath === null;

    if (modeType === S_IFLNK) {
      throw new ZipPackageError(`ZIP 内包含符号链接条目，上传包结构非法（拒绝符号链接以免漏算/逃逸）：${rawName}`);
    }
    if (modeType !== 0 && modeType !== S_IFDIR && modeType !== S_IFREG) {
      throw new ZipPackageError(`ZIP 条目声明了非普通文件/目录的 Unix 特殊文件类型 mode=0o${modeType.toString(8)}：${rawName}`);
    }

    if (!isDirectory) {
      // 文件名无尾斜杠（标准解压器如 .NET Expand-Archive / Python extractall 会落盘为真实文件），
      // 若却声明 S_IFDIR 或 DOS 目录属性，标准解压器仍会解出实体文件——必须拒绝，杜绝以目录名义隐藏大文件漏算体积。
      if (modeType === S_IFDIR) {
        throw new ZipPackageError(`ZIP 条目文件名无尾斜杠 '/'（标准解压器落盘为文件）却声明 Unix S_IFDIR 目录属性，拒绝歧义/隐藏文件条目：${rawName}`);
      }
      if (hasDosDirAttr) {
        throw new ZipPackageError(`ZIP 条目文件名无尾斜杠 '/' 却声明 DOS 目录属性位 (0x10)，拒绝歧义/隐藏文件条目：${rawName}`);
      }
    } else {
      if (modeType === S_IFREG) {
        throw new ZipPackageError(`ZIP 目录条目（尾斜杠或根目录项）声明了 Unix S_IFREG 普通文件类型位，属性冲突：${rawName}`);
      }
      assertEmptyDirectoryEntry(buffer, { rawName, method, crc, uncompressedSize, compressedSize, localHeaderOffset, flags });
    }

    if (!isDirectory) {
      if (seenPaths.has(normalizedPath)) {
        throw new ZipPackageError(`ZIP 内存在重复的规范化文件路径：${normalizedPath}`);
      }
      seenPaths.add(normalizedPath);
      files.push({
        index,
        path: normalizedPath,
        rawName,
        bytes: uncompressedSize,
        uncompressedSize,
        compressedSize,
        method,
        crc32: crc,
        flags,
        localHeaderOffset,
        externalAttrs,
        hostOs,
        dataStart: -1,
      });
      compressedBytes += compressedSize;
      uncompressedBytes += uncompressedSize;
    }

    cursor += recordLength;
  }

  if (cursor !== cdOffset + cdSize) {
    throw new ZipPackageError(`中央目录实际结束位置 (${cursor}) 与 EOCD 声明大小 (${cdOffset + cdSize}) 不一致`);
  }

  for (const file of files) {
    const segments = file.path.split('/');
    for (let i = 1; i < segments.length; i += 1) {
      const ancestor = segments.slice(0, i).join('/');
      if (seenPaths.has(ancestor)) {
        throw new ZipPackageError(`ZIP 内路径冲突：${ancestor} 既是文件又是 ${file.path} 的父目录`);
      }
    }
  }

  return {
    archiveBytes: buffer.length,
    entryCount: totalEntries,
    fileCount: files.length,
    compressedBytes,
    uncompressedBytes,
    comment,
    zip64,
    files,
    symlinkEntries,
    _buffer: buffer,
  };
}

// 目录条目（含 './' 根目录项）不允许携带非零负载：
// - uncompressedSize 必须为 0；
// - method=0 (stored) 时 compressedSize 也必须为 0；
// - method=8 (deflate) 时 Python zipfile 等生成器会写出 2 字节空 deflate 流（cSize=2, uSize=0），
//   因此 compressedSize>0 时按 maxOutputLength=1 试解压并严格断言实际输出长度为 0 且 CRC32 匹配声明值。
function assertEmptyDirectoryEntry(buffer, entry) {
  const { rawName, method, crc, uncompressedSize, compressedSize } = entry;
  if (uncompressedSize !== 0) {
    throw new ZipPackageError(`ZIP 目录条目携带非零解压字节负载（uncompressedSize=${uncompressedSize}），拒绝静默丢弃字节：${rawName}`);
  }
  if (compressedSize === 0) return;
  if (method !== 8) {
    throw new ZipPackageError(`ZIP 目录条目为非 deflate 存储且 compressedSize=${compressedSize} 非零，拒绝携带负载的目录项：${rawName}`);
  }

  const localHeaderOffset = entry.localHeaderOffset;
  assertRange(buffer, localHeaderOffset, 30, `目录条目 local header (${rawName})`);
  if (buffer.readUInt32LE(localHeaderOffset) !== LOCAL_SIGNATURE) {
    throw new ZipPackageError(`目录条目 local file header 签名错误：${rawName}`);
  }
  const localNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
  const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
  const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength;
  assertRange(buffer, dataStart, compressedSize, `目录条目数据区间 (${rawName})`);

  let inflated;
  try {
    inflated = inflateRawSync(buffer.subarray(dataStart, dataStart + compressedSize), { maxOutputLength: 1 });
  } catch (err) {
    throw new ZipPackageError(`ZIP 目录条目压缩负载解压后非空或流损坏：${rawName}（${err.message}）`);
  }
  if (inflated.length !== 0 || crc32(inflated) !== crc) {
    throw new ZipPackageError(`ZIP 目录条目携带隐藏非零负载或 CRC 不匹配：${rawName}`);
  }
}

export const DEFAULT_MAX_ZIP_UNCOMPRESSED_READ_BYTES = 512 * 1024 * 1024;

export function readZipEntryData(archive, entryOrPath) {
  const buffer = archive._buffer || archive;
  const entry = typeof entryOrPath === 'string'
    ? (archive.files || []).find((f) => f.path === entryOrPath)
    : entryOrPath;
  if (!entry) {
    throw new ZipPackageError(`ZIP 内找不到指定文件 entry：${String(entryOrPath)}`);
  }
  assertRange(buffer, entry.localHeaderOffset, 30, `local file header (${entry.path})`);
  if (buffer.readUInt32LE(entry.localHeaderOffset) !== LOCAL_SIGNATURE) {
    throw new ZipPackageError(`local file header 签名错误：${entry.path}`);
  }
  const localFlags = buffer.readUInt16LE(entry.localHeaderOffset + 6);
  const localMethod = buffer.readUInt16LE(entry.localHeaderOffset + 8);
  const localNameLength = buffer.readUInt16LE(entry.localHeaderOffset + 26);
  const localExtraLength = buffer.readUInt16LE(entry.localHeaderOffset + 28);
  const dataStart = entry.localHeaderOffset + 30 + localNameLength + localExtraLength;

  assertRange(buffer, entry.localHeaderOffset + 30, localNameLength + localExtraLength, `local header name/extra (${entry.path})`);
  const localNameBytes = buffer.subarray(entry.localHeaderOffset + 30, entry.localHeaderOffset + 30 + localNameLength);
  const centralNameBytes = Buffer.from(entry.rawName, (localFlags & 0x0800) ? 'utf8' : 'latin1');
  if (!localNameBytes.equals(centralNameBytes)) {
    throw new ZipPackageError(`local header 文件名与中央目录不一致（疑似 ZIP 混淆攻击）：${entry.path}`);
  }
  if (localMethod !== entry.method) {
    throw new ZipPackageError(`local header 压缩方式 (${localMethod}) 与中央目录 (${entry.method}) 不一致：${entry.path}`);
  }

  assertRange(buffer, dataStart, entry.compressedSize, `entry data (${entry.path})`);
  const compressed = buffer.subarray(dataStart, dataStart + entry.compressedSize);
  let data;
  try {
    if (entry.method === 0) {
      data = Buffer.from(compressed);
    } else if (entry.method === 8) {
      data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
    } else {
      throw new ZipPackageError(`不支持的压缩方式 method=${entry.method}：${entry.path}`);
    }
  } catch (err) {
    if (err instanceof ZipPackageError) throw err;
    throw new ZipPackageError(`解压 ZIP entry 失败：${entry.path}（${err.message}）`, 'ZIP_INFLATE_FAILED');
  }

  if (data.length !== entry.uncompressedSize) {
    throw new ZipPackageError(`ZIP entry 解压后字节数 (${data.length}) 与中央目录声明 (${entry.uncompressedSize}) 不一致：${entry.path}`);
  }
  const actualCrc = crc32(data);
  if (actualCrc !== entry.crc32) {
    throw new ZipPackageError(`ZIP entry CRC32 校验失败：${entry.path}（实际 0x${actualCrc.toString(16)}，声明 0x${entry.crc32.toString(16)}）`);
  }
  return data;
}
