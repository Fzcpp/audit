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
// 4) 最小 L3 探针 runL3Probe：AIR1 池校验 + 尽力触达 wasm/loadFont/canvas2d；
//    无包内资产（wasmUrl/fontPath 未显式给出）时对应项 skipped，不凭空调用。
//
// 证据层级：L1-static-host-shim（纯 Node 可测）。未在 L3 模拟器/L4 真机
// 实跑（docs/07 §8.2），结论不得外推为微信验收通过。

import { openContainer } from '../../ir/container.mjs';
import { SEC_STRINGS } from '../../ir-loader/format.mjs';
import { openAir1StringPoolReader } from '../../ir-wx/air1-pool-view.mjs';

export const WX_ENTRY_SCHEMA_VERSION = 'audit-wx-entry/1';
export const WX_ENTRY_EVIDENCE_LAYER = 'L1-static-host-shim';

// L3 探针日志前缀与生成启动器（tools/wx-build 的 launcherGameJs）共用同一
// 格式契约：每行形如 `[audit-wx-build] ...`，其中 AIR1 行固定
// `air1 sections=N bytes=M pool=ok|none poolCount=K name=<id>`，
// wasm/loadFont/canvas2d 行固定 `probe wasm ...` / `probe loadFont ...` /
// `probe canvas2d ...`。纯 Node 单测对本行格式做正则断言，L3 模拟器
// console 过滤只认该前缀（与 M286 取证口径一致）。
export const PROBE_LOG_PREFIX = '[audit-wx-build]';
export const WASM_URL_RE = /\.wasm(?:\.br)?$/i;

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

  // 最小 L3 探针（同步、绝不抛错）：loadSubpackage 成功后经本 entry 的
  // readAir1Package 读分包 AIR1（openContainer + ir-wx 池校验），再尽力
  // 触达 WXWebAssembly.instantiate（仅当 options.wasmUrl 指向包内
  // .wasm/.wasm.br 路径字符串时；字节 instantiate 在 wx 上不可靠，见
  // docs/07 §4）、wx.loadFont（仅当 options.fontPath 显式给出包内字体路径
  // ——即构建期已把字体拷入包内——时才真实调用；未给则 skipped，绝不凭空
  // 路径触发模拟器 ENOENT error 行，R2 P2-3；生成启动器同口径见
  // tools/wx-build 的 FONT_PATH）与 2D canvas
  // （createCanvas().getContext('2d').measureText）。每项结果打
  // 一行 [audit-wx-build] 结构化日志并汇总为结构化报告返回；宿主缺失任一
  // 能力只反映在报告字段里（status: 'unavailable'|'error'|...），不抛错。
  // 证据层级仍为 L1-static-host-shim：本函数在 Node/浏览器 mock 下的通过
  // 只证明契约自洽；L3 模拟器结论须用 wechatide 控制台日志另行取证。
  function runL3Probe(name, probeOptions = {}) {
    if (!isPlainObject(probeOptions)) throw new TypeError('runL3Probe: options must be a plain object');
    const logFn = typeof probeOptions.log === 'function' ? probeOptions.log : (typeof console !== 'undefined' && console && typeof console.log === 'function' ? console.log.bind(console) : null);
    const lines = [];
    const emit = (msg) => {
      const line = `${PROBE_LOG_PREFIX} ${msg}`;
      lines.push(line);
      if (logFn) {
        try { logFn(line); } catch { /* 探针日志失败绝不中断启动器 */ }
      }
    };
    const report = { name: String(name), air1: null, wasm: null, loadFont: null, canvas2d: null, lines };

    // 1) AIR1：分包须已 load 成功；读字节 → openContainer + 字符串池校验。
    try {
      const { container, strings, bytes } = readAir1Package(name, probeOptions.relPath || 'package.bin');
      const poolCount = strings ? strings.size : -1;
      report.air1 = {
        status: 'ok',
        sections: container.sections.length,
        bytes: bytes.byteLength,
        pool: strings ? 'ok' : 'none',
        poolCount,
      };
      emit(`air1 sections=${report.air1.sections} bytes=${report.air1.bytes} pool=${report.air1.pool} poolCount=${poolCount} name=${name}`);
    } catch (e) {
      report.air1 = { status: 'error', message: e && e.message ? e.message : String(e) };
      emit(`probe air1 error: ${name} ${report.air1.message}`);
    }

    // 2) WXWebAssembly：无 wasm 资产或无宿主全局都只报告、不伪造成功。
    const wasmHost = probeOptions.wxWebAssembly || (typeof WXWebAssembly !== 'undefined' ? WXWebAssembly : null) || (typeof WebAssembly !== 'undefined' ? WebAssembly : null);
    const wasmUrl = typeof probeOptions.wasmUrl === 'string' ? probeOptions.wasmUrl : null;
    if (!wasmHost || typeof wasmHost.instantiate !== 'function') {
      report.wasm = { status: 'unavailable' };
      emit('probe wasm unavailable: no instantiate host');
    } else if (!wasmUrl) {
      report.wasm = { status: 'skipped', reason: 'no wasm asset in package' };
      emit('probe wasm skipped: no wasm asset in package');
    } else if (wasmUrl.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').split('/').includes('..') || !WASM_URL_RE.test(wasmUrl)) {
      report.wasm = { status: 'invalid', url: wasmUrl };
      emit(`probe wasm invalid: ${wasmUrl}`);
    } else {
      const clean = wasmUrl.replace(/^\.\//, '').replace(/^\/+/, '');
      try {
        const out = wasmHost.instantiate(clean, {});
        const done = (res) => {
          const inst = (res && res.instance) || res;
          const exportsList = inst && inst.exports && typeof inst.exports === 'object' ? Object.keys(inst.exports) : [];
          report.wasm = { status: 'ok', url: clean, exports: exportsList };
          emit(`probe wasm instantiate ok: ${clean} exports=${exportsList.join(',')}`);
        };
        if (out && typeof out.then === 'function') {
          out.then(done, (err) => {
            report.wasm = { status: 'error', url: clean, message: err && err.message ? err.message : String(err) };
            emit(`probe wasm instantiate failed: ${clean} ${report.wasm.message}`);
          });
          report.wasm = { status: 'pending', url: clean };
        } else {
          done(out);
        }
      } catch (e) {
        report.wasm = { status: 'error', url: clean, message: e && e.message ? e.message : String(e) };
        emit(`probe wasm error: ${report.wasm.message}`);
      }
    }

    // 3) wx.loadFont：官方同步返回 family 字符串或 null（失败不抛）。仅在
    // 显式 fontPath（构建期 --font 已拷入包内）时真实调用；缺省 skipped，
    // 避免对不存在的固定路径无条件调用产生模拟器 [error] ENOENT 行（R2 P2-3）。
    try {
      if (typeof wx.loadFont !== 'function') {
        report.loadFont = { status: 'unavailable' };
        emit('probe loadFont unavailable');
      } else if (!probeOptions.fontPath) {
        report.loadFont = { status: 'skipped', reason: 'no font asset in package' };
        emit('probe loadFont skipped: no font asset in package');
      } else if (String(probeOptions.fontPath).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').split('/').includes('..')) {
        report.loadFont = { status: 'invalid', path: String(probeOptions.fontPath) };
        emit(`probe loadFont invalid: ${String(probeOptions.fontPath)}`);
      } else {
        const family = wx.loadFont(probeOptions.fontPath);
        const ok = typeof family === 'string' && family.length > 0;
        report.loadFont = { status: ok ? 'ok' : 'null', family: ok ? family : null, path: String(probeOptions.fontPath) };
        emit(`probe loadFont family=${ok ? family : (family === null ? 'null' : String(family))}`);
      }
    } catch (e) {
      report.loadFont = { status: 'error', message: e && e.message ? e.message : String(e) };
      emit(`probe loadFont error: ${report.loadFont.message}`);
    }

    // 4) 2D canvas：createCanvas().getContext('2d').measureText 可用性。
    try {
      if (typeof wx.createCanvas !== 'function') {
        report.canvas2d = { status: 'unavailable' };
        emit('probe canvas2d unavailable');
      } else {
        const canvas = wx.createCanvas();
        const ctx = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
        if (ctx && typeof ctx.measureText === 'function') {
          const width = ctx.measureText('Ag').width;
          report.canvas2d = { status: 'ok', measureWidth: width };
          emit(`probe canvas2d ok measure=${width}`);
        } else {
          report.canvas2d = { status: 'unavailable' };
          emit('probe canvas2d unavailable');
        }
      }
    } catch (e) {
      report.canvas2d = { status: 'error', message: e && e.message ? e.message : String(e) };
      emit(`probe canvas2d error: ${report.canvas2d.message}`);
    }

    return report;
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
    runL3Probe,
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
