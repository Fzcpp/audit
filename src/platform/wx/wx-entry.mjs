// audit 最小 wx-entry 逻辑（纯逻辑层：宿主在主包 game.js 启动器
// 成功回调后调用本契约的载荷读取面；构建期不复制本模块源码，
// 本文件自身不启动任何宿主副作用）。
//
// 职责：
// 1) bootToken 代次守卫（docs/07 §3.3）：每次 start 新建 token，stop 后
//    后续异步回调一律丢弃；定时器/rAF 双保险检查 token。
// 2) 分包加载：wx.loadSubpackage 成功回调后才读分包内 AIR1 .bin
//    （docs/07 §1：loadSubpackage 下载完自动执行代码；preDownload 只下载）。
// 3) AIR1 读取：wx.getFileSystemManager().readFileSync(path) 读 .bin
//    字节 → src/ir/openContainer 解析，字符串池走 src/ir-wx 零依赖读法。
//    不经 JSON、不经 inflate、不依赖宿主文本编解码器（docs/07 §3.4/§9.4）。
//
// 证据层级：L1-static-host-shim（纯 Node 可测）。未在 L3 模拟器/L4 真机
// 实跑（docs/07 §8.2），结论不得外推为微信验收通过。

import { openContainer } from '../../ir/container.mjs';
import { SEC_STRINGS } from '../../ir-loader/format.mjs';
import { openAir1StringPoolReader } from '../../ir-wx/air1-pool-view.mjs';

export const WX_ENTRY_SCHEMA_VERSION = 'audit-wx-entry/1';
export const WX_ENTRY_EVIDENCE_LAYER = 'L1-static-host-shim';

export class WxEntryError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'WxEntryError';
    this.code = code || 'WX_ENTRY_ERROR';
    this.errCode = this.code;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normalizeRoot(root) {
  return String(root).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function joinPosix(a, b) {
  const left = String(a).replace(/\/+$/, '');
  const right = String(b).replace(/^\/+/, '');
  return left ? `${left}/${right}` : right;
}

function readSyncBytes(fsManager, filePath, label) {
  if (!fsManager || typeof fsManager.readFileSync !== 'function') {
    throw new WxEntryError(`${label}: wx.getFileSystemManager().readFileSync is unavailable`, 'WX_ENTRY_FS_UNAVAILABLE');
  }
  let out;
  try {
    out = fsManager.readFileSync(filePath);
  } catch (e) {
    // 保留宿主错误码语义，包装为 entry 错误便于上层分流。
    const err = new WxEntryError(`${label}: readFileSync failed for ${filePath}: ${e && e.message ? e.message : String(e)}`, (e && e.errCode) || 'WX_ENTRY_READ_FAILED');
    err.cause = e;
    throw err;
  }
  if (out instanceof ArrayBuffer) return new Uint8Array(out);
  if (out instanceof Uint8Array) return out;
  if (ArrayBuffer.isView(out)) return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  throw new WxEntryError(`${label}: readFileSync returned non-byte value for ${filePath}`, 'WX_ENTRY_INVALID_BYTES');
}

export function createBootToken() {
  return { stopped: false, generation: 0 };
}

export function assertTokenLive(token, label) {
  if (!isTokenLive(token)) {
    throw new WxEntryError(`${label || 'wx-entry'}: boot token is stopped (stale generation callback dropped)`, 'WX_ENTRY_BOOT_STOPPED');
  }
}

export function isTokenLive(token) {
  if (!token || typeof token !== 'object') return false;
  if (token.stopped === true) return false;
  if (typeof token.stopped !== 'boolean') return false;
  return true;
}

export function createWxEntry(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createWxEntry: options must be a plain object');
  const wx = options.wx;
  if (!wx || typeof wx !== 'object') {
    throw new TypeError('createWxEntry: options.wx (host wx object) is required');
  }
  const subpackages = options.subpackages;
  if (!Array.isArray(subpackages) || subpackages.length === 0) {
    throw new TypeError('createWxEntry: options.subpackages must be a non-empty array of { name, root }');
  }
  const byName = new Map();
  for (const s of subpackages) {
    if (!isPlainObject(s) || typeof s.name !== 'string' || !s.name || typeof s.root !== 'string' || !s.root) {
      throw new TypeError('createWxEntry: each subpackage must be { name: string, root: string }');
    }
    if (byName.has(s.name)) throw new TypeError(`createWxEntry: duplicate subpackage name "${s.name}"`);
    byName.set(s.name, { name: s.name, root: normalizeRoot(s.root), independent: s.independent === true });
  }
  const schedule = typeof options.schedule === 'function' ? options.schedule : (fn) => { fn(); };
  const raf = typeof options.requestAnimationFrame === 'function'
    ? options.requestAnimationFrame
    : (typeof wx.requestAnimationFrame === 'function' ? wx.requestAnimationFrame.bind(wx) : null);
  const cancelRaf = typeof options.cancelAnimationFrame === 'function'
    ? options.cancelAnimationFrame
    : (typeof wx.cancelAnimationFrame === 'function' ? wx.cancelAnimationFrame.bind(wx) : null);
  const setTimeoutFn = typeof options.setTimeout === 'function'
    ? options.setTimeout
    : (typeof setTimeout === 'function' ? setTimeout : null);
  const clearTimeoutFn = typeof options.clearTimeout === 'function'
    ? options.clearTimeout
    : (typeof clearTimeout === 'function' ? clearTimeout : null);

  const loaded = new Set();
  let generation = 0;
  let currentToken = null;
  const pendingTimers = new Set();

  function loadSubpackageAsync(name) {
    return new Promise((resolve, reject) => {
      const decl = byName.get(name);
      if (!decl) {
        reject(new WxEntryError(`loadSubpackage: unknown subpackage "${name}"`, 'WX_ENTRY_SUBPACKAGE_NOT_FOUND'));
        return;
      }
      if (loaded.has(name)) { resolve(decl); return; }
      if (typeof wx.loadSubpackage !== 'function') {
        reject(new WxEntryError('loadSubpackage: wx.loadSubpackage is unavailable', 'WX_ENTRY_LOAD_SUBPACKAGE_UNAVAILABLE'));
        return;
      }
      let settled = false;
      wx.loadSubpackage({
        name,
        success(res) {
          if (settled) return;
          settled = true;
          loaded.add(name);
          resolve({ ...decl, result: res || {} });
        },
        fail(err) {
          if (settled) return;
          settled = true;
          const e = new WxEntryError(`loadSubpackage(${name}) failed: ${err && (err.errMsg || err.message) ? (err.errMsg || err.message) : String(err)}`, (err && err.errCode) || 'WX_ENTRY_LOAD_SUBPACKAGE_FAILED');
          e.cause = err;
          reject(e);
        },
      });
    });
  }

  function preDownloadSubpackageAsync(name) {
    return new Promise((resolve, reject) => {
      if (!byName.has(name)) {
        reject(new WxEntryError(`preDownloadSubpackage: unknown subpackage "${name}"`, 'WX_ENTRY_SUBPACKAGE_NOT_FOUND'));
        return;
      }
      if (typeof wx.preDownloadSubpackage !== 'function') {
        // 旧基础库无 preDownload：诚实拒绝，不偷偷走 loadSubpackage 执行。
        reject(new WxEntryError('preDownloadSubpackage: wx.preDownloadSubpackage is unavailable (requires base library >= 3.4.9)', 'WX_ENTRY_PREDOWNLOAD_UNAVAILABLE'));
        return;
      }
      let settled = false;
      wx.preDownloadSubpackage({
        name,
        success(res) { if (!settled) { settled = true; resolve(res || {}); } },
        fail(err) {
          if (settled) return;
          settled = true;
          reject(new WxEntryError(`preDownloadSubpackage(${name}) failed`, (err && err.errCode) || 'WX_ENTRY_PREDOWNLOAD_FAILED'));
        },
      });
    });
  }

  function readPackageFile(subName, relPath) {
    const decl = byName.get(subName);
    if (!decl) throw new WxEntryError(`readPackageFile: unknown subpackage "${subName}"`, 'WX_ENTRY_SUBPACKAGE_NOT_FOUND');
    if (!loaded.has(subName)) {
      throw new WxEntryError(`readPackageFile: subpackage "${subName}" is not loaded yet (call loadSubpackage first)`, 'WX_ENTRY_SUBPACKAGE_NOT_LOADED');
    }
    const rel = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (!rel || rel.split('/').includes('..')) {
      throw new WxEntryError(`readPackageFile: invalid relative path "${String(relPath)}"`, 'WX_ENTRY_INVALID_PATH');
    }
    const full = joinPosix(decl.root, rel);
    const fsManager = typeof wx.getFileSystemManager === 'function' ? wx.getFileSystemManager() : null;
    return readSyncBytes(fsManager, full, `readPackageFile(${subName})`);
  }

  function readAir1Package(subName, relPath = 'package.bin') {
    const bytes = readPackageFile(subName, relPath);
    let container;
    try {
      // openContainer 接受 ArrayBuffer/Uint8Array；统一传字节副本的 buffer 视图。
      container = openContainer(bytes);
    } catch (e) {
      const err = new WxEntryError(`readAir1Package(${subName}/${relPath}): openContainer failed: ${e && e.message ? e.message : String(e)}`, 'WX_ENTRY_AIR1_OPEN_FAILED');
      err.cause = e;
      throw err;
    }
    let strings = null;
    const secIdx = container.sections.findIndex((s) => s.sectionType === SEC_STRINGS);
    if (secIdx >= 0) {
      try {
        // 复用 ir-wx/air1-pool-view：校验 elementStride=0 与目录 elementCount
        // 和池头 stringCount 一致（原直接 createUtf16StringPoolReader 漏此两项）。
        strings = openAir1StringPoolReader(container);
      } catch (e) {
        const err = new WxEntryError(`readAir1Package(${subName}/${relPath}): string pool reader failed: ${e && e.message ? e.message : String(e)}`, 'WX_ENTRY_STRING_POOL_FAILED');
        err.cause = e;
        throw err;
      }
    }
    return { container, strings, bytes };
  }

  function start() {
    if (currentToken && currentToken.stopped !== true) {
      throw new WxEntryError('wx-entry.start: already started (call stop() before starting a new generation)', 'WX_ENTRY_ALREADY_STARTED');
    }
    generation += 1;
    const token = { stopped: false, generation };
    currentToken = token;
    return token;
  }

  function stop() {
    if (!currentToken) return;
    currentToken.stopped = true;
    for (const id of pendingTimers) {
      if (clearTimeoutFn) { try { clearTimeoutFn(id); } catch { /* ignore */ } }
    }
    pendingTimers.clear();
    currentToken = null;
  }

  function guard(token, fn, label) {
    return function guarded(...args) {
      if (token.stopped === true) return undefined;
      return fn(...args);
    };
  }

  function scheduleGuarded(token, fn, delay) {
    if (!setTimeoutFn) {
      // 宿主无 setTimeout 注入时退 schedule 同步形态，但仍做 token 守卫。
      return schedule(() => { if (token.stopped !== true) fn(); });
    }
    const id = setTimeoutFn(() => {
      pendingTimers.delete(id);
      if (token.stopped === true) return;
      fn();
    }, delay === undefined ? 0 : delay);
    pendingTimers.add(id);
    return id;
  }

  function requestFrame(token, cb) {
    if (typeof cb !== 'function') throw new TypeError('requestFrame: callback must be a function');
    if (token.stopped === true) return 0;
    if (!raf) {
      // 无宿主 rAF 时用 schedule 退化一帧（纯 Node 测试形态）。
      schedule(() => { if (token.stopped !== true) cb(Date.now()); });
      return 0;
    }
    return raf((ts) => {
      if (token.stopped === true) return;
      cb(ts);
    });
  }

  function cancelFrame(id) {
    if (cancelRaf && id) { try { cancelRaf(id); } catch { /* ignore */ } }
  }

  return Object.freeze({
    schemaVersion: WX_ENTRY_SCHEMA_VERSION,
    evidenceLayer: WX_ENTRY_EVIDENCE_LAYER,
    loadSubpackage: loadSubpackageAsync,
    preDownloadSubpackage: preDownloadSubpackageAsync,
    isLoaded(name) { return loaded.has(name); },
    loadedSubpackages() { return [...loaded].sort(); },
    readPackageFile,
    readAir1Package,
    start,
    stop,
    guard,
    scheduleGuarded,
    requestFrame,
    cancelFrame,
    get generation() { return generation; },
    get currentToken() { return currentToken; },
    subpackages() { return [...byName.values()].map((v) => ({ ...v })); },
  });
}

export function createBootTokenEntry(options = {}) {
  const entry = createWxEntry(options);
  return entry;
}
