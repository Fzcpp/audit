// audit 自有微信小游戏环境 shim（纯 Node 可测，不依赖 typora）。
//
// 证据层级声明：本模块仅提供 L1-static / L0-host-adapter 形态——在 Node 或
// 浏览器中以可注入的读写回调模拟 wx 宿主接口面。未在微信开发者工具模拟器
// （L3）或真机 JSVM（L4）实跑，故任何「微信可用」结论都不由此模块导出。
// 约束依据 docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md §1/§3/§4/§8.2 与
// §9.4 第 1 条（audit 自有 wx shim + 最小 wx-entry/构建链路）。
//
// 设计红线：
// - 无强制第三方依赖、无 node: 导入，browser-safe/Node 双运行。
// - 无 globalThis 污染：createWxEnv 返回隔离实例；installWxEnv 显式把
//   wx 挂到指定宿主才生效，且 dispose() 可回收。
// - 未实现的 API 一律 fail-closed：wx.<api> 调用即抛 WxShimUnsupportedError
//   （errCode='WX_SHIM_UNSUPPORTED_API'），绝不静默 no-op。
// - 语义面只收最小集合：系统信息、胶囊 rect、画布/图片、文件系统、
//   分包加载状态、字体加载、动画帧；其余高频 API 显式拒绝或走记录型事件注册。

export const WX_ENV_SCHEMA_VERSION = 'audit-wx-env/1';
export const WX_ENV_EVIDENCE_LAYER = 'L1-static-host-shim';

export class WxShimUnsupportedError extends Error {
  constructor(apiName, hint) {
    super(`wx.${apiName} is not implemented by audit wx-env shim (fail-closed); ${hint || 'provide real wx host or extend shim explicitly'}`);
    this.name = 'WxShimUnsupportedError';
    this.code = 'WX_SHIM_UNSUPPORTED_API';
    this.errCode = 'WX_SHIM_UNSUPPORTED_API';
    this.apiName = apiName;
  }
}

export class WxShimError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'WxShimError';
    this.code = code || 'WX_SHIM_ERROR';
    this.errCode = this.code;
  }
}

function typedCauseError(message, code, cause) {
  const err = new WxShimError(message, code);
  err.cause = cause;
  return err;
}

// 已实现（有真实行为）的 API 面——枚举非零 stub 的机器可查清单。
export const WX_ENV_IMPLEMENTED_APIS = Object.freeze([
  'getSystemInfoSync',
  'getWindowInfo',
  'getDeviceInfo',
  'getMenuButtonBoundingClientRect',
  'createCanvas',
  'createImage',
  'createOffscreenCanvas',
  'getFileSystemManager',
  'loadSubpackage',
  'preDownloadSubpackage',
  'loadFont',
  'getTextLineHeight',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'onTouchStart',
  'onTouchMove',
  'onTouchEnd',
  'onTouchCancel',
  'onWindowResize',
  'onShow',
  'onHide',
  'offTouchStart',
  'offTouchMove',
  'offTouchEnd',
  'offTouchCancel',
  'offWindowResize',
  'offShow',
  'offHide',
  'getStorageSync',
  'setStorageSync',
  'removeStorageSync',
  'clearStorageSync',
  'getStorageInfoSync',
  'getStorageInfo',
  'getStorage',
  'setStorage',
  'removeStorage',
  'clearStorage',
  'getLaunchOptionsSync',
  '__audit_listApis',
  '__audit_dispatchTouch',
  '__audit_dispatchResize',
  '__audit_dispatchLifecycle',
  '__audit_getState',
]);

// 显式拒绝面（76 项）：常见但未实现，一律 fail-closed（枚举可查，便于审计）。
// M777: 同步/异步 Storage 与 off* 注销面已实现（见 WX_ENV_IMPLEMENTED_APIS），
// 不再列入拒绝面；其余高频 API 仍 fail-closed。
// M803: getStorageInfo 异步面已实现（与 getStorageInfoSync 同存同形）。
export const WX_ENV_UNSUPPORTED_APIS = Object.freeze([
  'login',
  'checkout',
  'getUserInfo',
  'authorize',
  'openSetting',
  'navigateToMiniProgram',
  'shareAppMessage',
  'showShareMenu',
  'updateShareMenu',
  'request',
  'uploadFile',
  'downloadFile',
  'connectSocket',
  'createWebAudioContext',
  'createInnerAudioContext',
  'createVideoContext',
  'vibrateShort',
  'vibrateLong',
  'setClipboardData',
  'getClipboardData',
  'scanCode',
  'openDocument',
  'getRecorderManager',
  'getBackgroundAudioManager',
  'createLivePlayerContext',
  'createLivePusherContext',
  'createVKSession',
  'createXRSession',
  'loadFontFace',
  'requestSubscribeMessage',
  'reportEvent',
  'reportAnalytics',
  'checkIsAddedToMyMiniProgram',
  'getRealtimeLogManager',
  'getLogManager',
  'getUpdateManager',
  'exitMiniProgram',
  'restartMiniProgram',
  'onCopyUrl',
  'onMemoryWarning',
  'onAudioInterruptionBegin',
  'onAudioInterruptionEnd',
  'onNetworkStatusChange',
  'onUnhandledRejection',
  'showToast',
  'hideToast',
  'showLoading',
  'hideLoading',
  'showModal',
  'showActionSheet',
  'previewImage',
  'saveImageToPhotosAlbum',
  'getImageInfo',
  'chooseImage',
  'chooseMedia',
  'chooseVideo',
  'getVideoInfo',
  'createCameraContext',
  'requestPointerLock',
  'exitPointerLock',
  'setKeepScreenOn',
  'getBatteryInfoSync',
  'createIntersectionObserver',
  'createSelectorQuery',
  'createMediaQueryObserver',
  'pageScrollTo',
  'setNavigationBarTitle',
  'setNavigationBarColor',
  'showNavigationBarLoading',
  'hideNavigationBarLoading',
  'setTabBarItem',
  'hideTabBar',
  'showTabBar',
  'setTabBarStyle',
  'setTabBarBadge',
  'removeTabBarBadge',
]);

const DEFAULT_SYSTEM_INFO = Object.freeze({
  brand: 'audit-shim',
  model: 'audit-shim-model',
  system: 'audit-shim-os',
  platform: 'devtools',
  pixelRatio: 2,
  screenWidth: 390,
  screenHeight: 844,
  windowWidth: 390,
  windowHeight: 844,
  statusBarHeight: 44,
  safeArea: { left: 0, right: 390, top: 44, bottom: 834, width: 390, height: 790 },
  language: 'zh_CN',
  version: '8.0.0',
  SDKVersion: '3.4.9',
  benchmarkLevel: 30,
  host: { appId: 'audit-shim' },
});

const DEFAULT_MENU_BUTTON = Object.freeze({
  left: 296,
  top: 48,
  width: 87,
  height: 32,
  right: 383,
  bottom: 80,
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}



// M1212: keys that must never be copied by assignment/spread during a clone —
// `o['__proto__'] = obj` replaces o's prototype instead of creating an own
// property, so a crafted systemInfo override could hijack the prototype of
// every returned info object (and drop the key). Skip them at every depth;
// skipping (not throwing) keeps a stray key from bricking env construction.
function isDangerousCloneKey(k) {
  return k === '__proto__' || k === 'constructor' || k === 'prototype';
}

function clonePlain(v) {
  if (Array.isArray(v)) return v.map(clonePlain);
  if (isPlainObject(v)) {
    const o = {};
    for (const k of Object.keys(v)) {
      if (isDangerousCloneKey(k)) continue;
      o[k] = clonePlain(v[k]);
    }
    return o;
  }
  return v;
}

function mergeSystemInfo(base, override) {
  const out = clonePlain(base);
  if (!isPlainObject(override)) return out;
  for (const k of Object.keys(override)) {
    if (isDangerousCloneKey(k)) continue;
    const v = override[k];
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = { ...out[k], ...clonePlain(v) };
    } else {
      out[k] = clonePlain(v);
    }
  }
  return out;
}

function validateSystemInfo(info, label) {
  const w = info.windowWidth;
  const h = info.windowHeight;
  if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0) {
    throw new WxShimError(`${label}: windowWidth must be a positive finite number, got ${String(w)}`, 'WX_SHIM_INVALID_SYSTEM_INFO');
  }
  if (typeof h !== 'number' || !Number.isFinite(h) || h <= 0) {
    throw new WxShimError(`${label}: windowHeight must be a positive finite number, got ${String(h)}`, 'WX_SHIM_INVALID_SYSTEM_INFO');
  }
  // M1212: safeArea/host are nested plain objects in every real wx shape;
  // a string/array override would otherwise replace them wholesale and leak
  // a non-object safeArea through getWindowInfo/getSystemInfoSync.
  for (const k of ['safeArea', 'host']) {
    if (info[k] !== undefined && !isPlainObject(info[k])) {
      throw new WxShimError(`${label}: ${k} must be a plain object, got ${Array.isArray(info[k]) ? 'array' : typeof info[k]}`, 'WX_SHIM_INVALID_SYSTEM_INFO');
    }
  }
}

function normalizePath(p) {
  let s = String(p).replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  if (s === '' || s === '.') return '.';
  // M863: collapse redundant separators and '.' segments, and resolve '..'
  // lexically (clamped at the root) so a package-subtree guard cannot be
  // bypassed through 'a//b', 'a/./b' or 'a/../a/b' spellings of a guarded
  // path. The wave21 fix-pass preserved a leading '/' and any 'scheme://'
  // pin as distinct keys; rev-m863-b4yi P2-1 probed that '/games/...' and
  // 'wxfile://games/...' (indeed any scheme) materialize parallel writable
  // slots beside the canonical package key, bypassing every guard. All
  // spellings now canonicalize onto ONE namespace: a leading '/' is
  // stripped and a leading 'scheme://' pin is dropped, so '/games/a/x.js',
  // 'wxfile://games/a/x.js' and 'games/a/x.js' are the same storage key.
  // '..' above the root clamps at the root (POSIX absolute semantics), so a
  // leading '../' respelling cannot escape into a side slot either.
  // saveFile re-stamps the configured user-data pin on its RESULT string
  // (ShimFileSystem.saveEntryCore), so wx.env.USER_DATA_PATH consumers still
  // see a 'wxfile://usr/...' shaped saved path.
  const schemeAt = s.indexOf('://');
  if (schemeAt > 0 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(s.slice(0, schemeAt))) {
    s = s.slice(schemeAt + 3);
    while (s.startsWith('./')) s = s.slice(2);
  }
  const out = [];
  for (const part of s.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(part);
  }
  const joined = out.join('/');
  // M863 round-3 (rev-m863-r2 P2-1): ONE canonical root key '.' for every
  // root/empty spelling ('', '.', '..', '/', 'wxfile://' after scheme strip,
  // and any empty-joined clamp) so the seeded _dirs '.' is found for all of
  // them; '' must never materialize as a parallel root slot/dir.
  if (joined === '') return '.';
  return joined;
}

function dirnamePosix(p) {
  // M863 canonical keys never start with '/' or carry a scheme pin, so the
  // empty dirname is the root directory '.' (dirs seed '.' at construction).
  const i = p.lastIndexOf('/');
  return i < 0 ? '.' : p.slice(0, i) || '.';
}

function basenamePosix(p) {
  const i = p.lastIndexOf('/');
  return i < 0 ? p : p.slice(i + 1);
}

function validateMenuButton(rect, label) {
  if (!isPlainObject(rect)) throw new WxShimError(`${label}: menu button rect must be an object`, 'WX_SHIM_INVALID_MENU_BUTTON');
  // M1212: left/top/width/height are required; right/bottom are derivable
  // (the derivation below was dead code while every key was required).
  // A rect whose right/bottom disagree with left+width / top+height breaks
  // the geometric invariant callers (and the existing consistency test)
  // rely on, so it is rejected instead of being returned verbatim.
  // Negative origins are likewise rejected (width/height already were).
  for (const k of ['left', 'top', 'width', 'height']) {
    if (typeof rect[k] !== 'number' || !Number.isFinite(rect[k])) {
      throw new WxShimError(`${label}: menu button rect.${k} must be a finite number, got ${String(rect[k])}`, 'WX_SHIM_INVALID_MENU_BUTTON');
    }
  }
  for (const k of ['right', 'bottom']) {
    if (rect[k] !== undefined && (typeof rect[k] !== 'number' || !Number.isFinite(rect[k]))) {
      throw new WxShimError(`${label}: menu button rect.${k} must be a finite number, got ${String(rect[k])}`, 'WX_SHIM_INVALID_MENU_BUTTON');
    }
  }
  if (rect.width < 0 || rect.height < 0) {
    throw new WxShimError(`${label}: menu button rect width/height must be >= 0`, 'WX_SHIM_INVALID_MENU_BUTTON');
  }
  if (rect.left < 0 || rect.top < 0) {
    throw new WxShimError(`${label}: menu button rect left/top must be >= 0`, 'WX_SHIM_INVALID_MENU_BUTTON');
  }
  const right = rect.right !== undefined ? rect.right : rect.left + rect.width;
  const bottom = rect.bottom !== undefined ? rect.bottom : rect.top + rect.height;
  if (Math.abs(right - (rect.left + rect.width)) > 1e-9 || Math.abs(bottom - (rect.top + rect.height)) > 1e-9) {
    throw new WxShimError(`${label}: menu button rect right/bottom must equal left+width / top+height`, 'WX_SHIM_INVALID_MENU_BUTTON');
  }
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    right,
    bottom,
  };
}

// 路径型文件系统错误工厂——形态对齐真实 wx fail 回调 { errMsg, errCode }。
function fsError(api, msg, code) {
  const e = { errMsg: `${api}:fail ${msg}`, errCode: code || 1 };
  return e;
}

function fsPathIssue(p, api) {
  if (typeof p !== 'string' || p.length === 0) {
    return { msg: `wx.getFileSystemManager().${api}: filePath must be a non-empty string`, code: 'WX_SHIM_INVALID_PATH' };
  }
  if (p.includes('\0')) {
    return { msg: `wx.getFileSystemManager().${api}: filePath contains NUL`, code: 'WX_SHIM_INVALID_PATH' };
  }
  return null;
}

function assertFsPath(p, api) {
  const issue = fsPathIssue(p, api);
  if (issue) throw new WxShimError(issue.msg, issue.code);
  return p;
}

// ---------------------------------------------------------------------------
// ShimCanvas / ShimImage
// ---------------------------------------------------------------------------

class ShimCanvas {
  constructor(env, kind, opts) {
    this._env = env;
    this.kind = kind;
    this._width = validateDimension(opts && opts.width !== undefined ? opts.width : env._systemInfo.windowWidth, 'canvas.width');
    this._height = validateDimension(opts && opts.height !== undefined ? opts.height : env._systemInfo.windowHeight, 'canvas.height');
    this._contextType = null;
    this._context = null;
    this.style = { width: '', height: '', display: '' };
    this._isScreen = kind === 'screen';
  }
  get width() { return this._width; }
  set width(v) { this._width = validateDimension(v, 'canvas.width'); this._context = null; this._contextType = null; this._contextAttrs = undefined; }
  get height() { return this._height; }
  set height(v) { this._height = validateDimension(v, 'canvas.height'); this._context = null; this._contextType = null; this._contextAttrs = undefined; }
  getContext(type, attrs) {
    // 记住首次创建时的 attrs，供 getContextAttributes 只读回读（再调不同
    // attrs 不新建/不改形态，与真实 canvas 的 contextAttributes 语义一致）。
    // M777 G3: 2d 返回前补齐 _type 标记（与 webgl 的 ctx._type 对齐），
    // 并给 canvas 本身挂 getContextAttributes（浏览器 HTMLCanvasElement
    // 形态：2d 返回 2d attrs、webgl 返回 {}、无 context 返回 {}）。
    if (this._contextAttrs === undefined) {
      this._contextAttrs = isPlainObject(attrs) ? { ...attrs } : {};
    }
    const t = String(type === undefined ? '2d' : type);
    if (t !== '2d' && t !== 'webgl' && t !== 'webgl2' && t !== 'experimental-webgl') {
      throw new WxShimError(`canvas.getContext: unsupported context type "${t}" (fail-closed)`, 'WX_SHIM_UNSUPPORTED_CONTEXT');
    }
    if (this._context && this._contextType === t) return this._context;
    if (this._context && this._contextType !== t) {
      throw new WxShimError(`canvas.getContext: canvas already has a "${this._contextType}" context; cannot create "${t}"`, 'WX_SHIM_CONTEXT_TYPE_MISMATCH');
    }
    if (this._contextType === '2d' && t !== '2d') {
      throw new WxShimError('canvas.getContext: 2d canvas cannot become webgl', 'WX_SHIM_CONTEXT_TYPE_MISMATCH');
    }
    const ctx = this._env._createContext(this, t);
    this._context = ctx;
    this._contextType = t;
    return ctx;
  }
  // M777 G3: canvas 级 getContextAttributes（浏览器形态）——2d 返回首次
  // 创建 attrs 副本、webgl 系返回 {}（垫片未记录 GL attrs）、尚无 context
  // 返回 {}。与 ctx.getContextAttributes 并存，互不干扰。
  getContextAttributes() {
    if (this._contextType === '2d') return { ...(this._contextAttrs || {}) };
    return {};
  }
  // M777 G3: canvas.toBlob 静态占位——与 toDataURL 同口径回 1x1 透明 PNG；
  // callback 必传（浏览器 TypeError 形态），mime 非法 fail-closed。
  toBlob(callback, mime) {
    if (typeof callback !== 'function') {
      throw new TypeError('canvas.toBlob: callback must be a function');
    }
    const m = mime === undefined ? 'image/png' : String(mime);
    if (m !== 'image/png' && m !== 'image/jpeg' && m !== 'image/webp') {
      throw new WxShimError(`canvas.toBlob: unsupported mime "${m}"`, 'WX_SHIM_UNSUPPORTED_MIME');
    }
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    let bin = '';
    for (let i = 0; i < pngB64.length; i += 4) {
      const chunk = pngB64.slice(i, i + 4);
      const n = parseInt(chunk.replace(/=/g, 'A'), 36);
      // 纯 JS base64 解码（与 stringToBytes 的 base64 分支同口径，内联避免
      // 依赖文件系统段的 bytesToString 顺序耦合）。
      const lut = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
      let val = 0; let bits = 0;
      for (const ch of chunk) {
        if (ch === '=') { bits = 0; break; }
        const idx = lut.indexOf(ch);
        if (idx < 0) continue;
        val = (val << 6) | idx; bits += 6;
        if (bits >= 8) { bits -= 8; bin += String.fromCharCode((val >> bits) & 0xff); }
      }
    }
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i) & 0xff;
    const blob = {
      size: bytes.length,
      type: m,
      arrayBuffer: () => Promise.resolve(bytes.slice().buffer),
      text: () => Promise.resolve(bytesToString(bytes, 'utf8')),
    };
    queueMicrotask(() => callback(blob));
    return undefined;
  }
  toDataURL(mime) {
    // 静态形态：返回 1x1 透明 PNG data URL 占位，不伪造绘制内容。
    const m = mime === undefined ? 'image/png' : String(mime);
    if (m !== 'image/png' && m !== 'image/jpeg' && m !== 'image/webp') {
      throw new WxShimError(`canvas.toDataURL: unsupported mime "${m}"`, 'WX_SHIM_UNSUPPORTED_MIME');
    }
    return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  }
  requestPointerLock() {
    throw new WxShimUnsupportedError('canvas.requestPointerLock', 'pointer lock is not part of the minimal shim surface');
  }
  // M832: transferControlToOffscreen 显式 fail-closed（与 requestPointerLock
  // 同口径）——垫片没有 offscreen/独立线程渲染面，不 goto 伪造。真实 wx 的
  // 同名入口在 worker 场景才有意义，静态垫片无对应面。
  transferControlToOffscreen() {
    throw new WxShimUnsupportedError('canvas.transferControlToOffscreen', 'offscreen control transfer is not part of the minimal shim surface');
  }
}

function validateDimension(v, label) {
  // M1212: a blank string coerces via Number('') === 0 and silently made a
  // 0-sized canvas; treat empty/whitespace strings as invalid (numeric
  // strings like '10' / '10.9' keep working for existing callers).
  if (typeof v === 'string' && v.trim() === '') {
    throw new WxShimError(`${label}: must be a non-negative finite number, got ${String(v)}`, 'WX_SHIM_INVALID_DIMENSION');
  }
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
    throw new WxShimError(`${label}: must be a non-negative finite number, got ${String(v)}`, 'WX_SHIM_INVALID_DIMENSION');
  }
  return Math.floor(n);
}

class ShimImage {
  constructor(env) {
    this._env = env;
    this._src = '';
    this.width = 0;
    this.height = 0;
    this.naturalWidth = 0;
    this.naturalHeight = 0;
    this.complete = false;
    this.onload = null;
    this.onerror = null;
    // M863: settled load outcome so decode() after a failure rejects
    // immediately instead of hanging on a never-again load event.
    this._loadState = null; // null | 'loaded' | 'failed'
    this._loadError = null;
    this._loadToken = null;
  }
  get src() { return this._src; }
  set src(v) {
    const s = v === null || v === undefined ? '' : String(v);
    this._src = s;
    this.complete = false;
    this._loadState = null;
    this._loadError = null;
    const token = {};
    this._loadToken = token;
    this.width = 0; this.height = 0; this.naturalWidth = 0; this.naturalHeight = 0;
    if (!s) return;
    // 异步解码形态：队列后回调，等同真实 wx.createImage 的异步 onload。
    const env = this._env;
    if (typeof env._schedule !== 'function') {
      throw new WxShimError('shim scheduler unavailable', 'WX_SHIM_SCHEDULER_UNAVAILABLE');
    }
    env._schedule(() => {
      if (this._loadToken !== token) return; // superseded by a newer src assignment
      const res = env._resolveImage(s);
      if (!res || res.ok !== true) {
        this._fail(new Error(`image load failed: ${s}`));
        return;
      }
      this._loadState = 'loaded';
      this.width = res.width || 0;
      this.height = res.height || 0;
      this.naturalWidth = this.width;
      this.naturalHeight = this.height;
      this.complete = true;
      if (typeof this.onload === 'function') {
        this.onload({ type: 'load', target: this });
      }
    });
  }
  _fail(err) {
    this.complete = false;
    this._loadState = 'failed';
    this._loadError = err instanceof Error ? err : new Error(String(err));
    if (typeof this.onerror === 'function') {
      this.onerror({ type: 'error', target: this, error: err });
    }
  }
  // M832: Image.decode()——与既有 complete 口径一致：已 complete 则 resolved，
  // 尚无结果（无 src/解码中）则等首次 onload/onerror 定局；失败 reject。
  // decode 与 src 的 onload/onerror 并存不互斥（真实浏览器形态）。
  decode() {
    if (this.complete) return Promise.resolve(undefined);
    if (!this._src) return Promise.reject(new Error('shim image decode: no src'));
    // M863: a load that already failed will never fire again — settle now
    // instead of hanging on handlers that only the (past) load would trigger.
    if (this._loadState === 'failed') return Promise.reject(this._loadError || new Error('shim image decode: image load failed'));
    return new Promise((resolve, reject) => {
      const prevLoad = this.onload;
      const prevErr = this.onerror;
      this.onload = (ev) => {
        this.onload = prevLoad;
        this.onerror = prevErr;
        if (typeof prevLoad === 'function') prevLoad(ev);
        resolve(undefined);
      };
      this.onerror = (ev) => {
        this.onload = prevLoad;
        this.onerror = prevErr;
        if (typeof prevErr === 'function') prevErr(ev);
        reject(ev && ev.error ? ev.error : new Error('shim image decode failed'));
      };
    });
  }
}

function isWebpPath(p) {
  return /\.webp(?:[?#]|$)/i.test(String(p));
}

// ---------------------------------------------------------------------------
// 事件注册表（只登记、不通知宿主；dispatch 由测试/宿主主动触发）
// ---------------------------------------------------------------------------

class ListenerBag {
  constructor() { this._map = new Map(); }
  add(name, fn) {
    if (typeof fn !== 'function') throw new TypeError(`wx.on${name}: handler must be a function`);
    let set = this._map.get(name);
    if (!set) { set = new Set(); this._map.set(name, set); }
    set.add(fn);
  }
  // M777: off* 注销——与 on* 对称：传函数只删该 handler（未知 handler 为
  // no-op）；不传参删整类（真实 wx 的 off* 要求传回调，缺省整删是垫片放宽，
  // 与浏览器 removeEventListener 不同、与 wx 官方签名「必须传回调」亦不同；
  // 本 shim 显式声明为放宽，便于测试清理）。返回是否实际删掉一条。
  // M1212: 传了非函数非 undefined 的参数（如字符串/null/对象）不再静默删
  // 整类——那是调用方笔误，与 on* 的 TypeError 口径对称，fail-closed 抛错。
  remove(name, fn) {
    if (fn !== undefined && typeof fn !== 'function') {
      throw new TypeError(`wx.off${name}: handler must be a function if provided`);
    }
    const set = this._map.get(name);
    if (!set) return false;
    if (typeof fn !== 'function') {
      const had = set.size > 0;
      this._map.delete(name);
      return had;
    }
    const had = set.delete(fn);
    if (set.size === 0) this._map.delete(name);
    return had;
  }
  dispatch(name, payload) {
    const set = this._map.get(name);
    let count = 0;
    if (set) {
      // ADR-037: handler 异常不隔离吞没——直接上抛并终止本次 dispatch，
      // 后续 handler 不再执行（调用方拿到真实异常而非静默继续）。
      for (const fn of [...set]) {
        fn(payload);
        count += 1;
      }
    }
    return count;
  }
  count(name) {
    const set = this._map.get(name);
    return set ? set.size : 0;
  }
  names() { return [...this._map.keys()]; }
  clear() { this._map.clear(); }
}

// ---------------------------------------------------------------------------
// 文件系统（内存 Map；packageFiles 只读视图 + writable 面）
// ---------------------------------------------------------------------------

class ShimFileSystem {
  constructor(env, opts) {
    this._env = env;
    this._files = new Map();
    this._dirs = new Set(['.']);
    const seed = opts.files || {};
    if (isPlainObject(seed)) {
      for (const k of Object.keys(seed)) {
        const v = seed[k];
        if (v instanceof Uint8Array || v instanceof ArrayBuffer || typeof v === 'string') {
          // M1212: copy binary seeds so later caller mutation cannot rewrite
          // seeded bytes (strings are immutable and stored as-is).
          this._files.set(normalizePath(k), typeof v === 'string' ? v : copyBytes(v));
          this._addParentDirs(k);
        }
      }
    }
    this._packageFiles = new Set();
    const pf = opts.packageFiles || [];
    if (Array.isArray(pf)) {
      for (const p of pf) if (typeof p === 'string') this._packageFiles.add(normalizePath(p));
    }
    // M863: packageOnly trees (declared package files without seeded bytes)
    // still have directory topology — a package file's parents exist as
    // directories so stat/access/readdir traversal agrees with the file's
    // own reachability (the M832-r3 rename guard assumes the same shape).
    for (const pk of this._packageFiles) this._addParentDirs(pk);
    this._userDataPath = opts.userDataPath !== undefined ? String(opts.userDataPath) : 'wxfile://usr';
    // M863 round-2 (rev-m863-b4yi P2-2): the shim's own user-data root exists
    // by definition — seed it (and its parent chain) as a directory so the
    // canonical flow `mkdirSync(wx.env.USER_DATA_PATH + '/sub')` satisfies
    // the non-recursive parent check instead of failing DIR_NOT_FOUND.
    // Keys are canonical here ('wxfile://usr' -> 'usr'), so with the
    // single-namespace normalizePath every spelling of the root agrees.
    const udpKey = normalizePath(this._userDataPath);
    if (udpKey && udpKey !== '.') {
      this._dirs.add(udpKey);
      this._addParentDirs(udpKey + '/_');
    }
  }
  _addParentDirs(filePath) {
    let d = dirnamePosix(normalizePath(filePath));
    while (d && d !== '.' && d !== '/') {
      this._dirs.add(d);
      const nd = dirnamePosix(d);
      if (nd === d) break;
      d = nd;
    }
  }
  _lookup(p) {
    const np = normalizePath(p);
    if (this._files.has(np)) return { found: true, value: this._files.get(np), inPackage: this._packageFiles.has(np) };
    if (this._packageFiles.has(np)) return { found: true, value: null, inPackage: true, packageOnly: true };
    return { found: false };
  }
  // M77 hot path: the manager object is built once and reused. Callers
  // hammer getFileSystemManager() per I/O op (e.g. wx-entry readSyncBytes
  // per package file); rebuilding ~26 closures per call dominated FS
  // latency. Identity is stable and all state lives on `self` (the env's
  // ShimFileSystem), so reuse is transparent. Methods close over `self`
  // captured at first build — same isolation as before.
  _manager = null;

  getFileSystemManager() {
    if (this._manager) return this._manager;
    const self = this;
    const env = this._env;
    const callbacks = (opts, api) => {
      const o = isPlainObject(opts) ? opts : {};
      return {
        success: typeof o.success === 'function' ? o.success : null,
        fail: typeof o.fail === 'function' ? o.fail : null,
        complete: typeof o.complete === 'function' ? o.complete : null,
        api,
      };
    };
    const invoke = (cb, kind, payload) => {
      const fn = cb[kind];
      if (typeof fn === 'function') fn(payload);
    };
    const done = (cb, err, okPayload) => {
      if (err) {
        invoke(cb, 'fail', err);
        invoke(cb, 'complete', err);
        return err;
      }
      invoke(cb, 'success', okPayload);
      invoke(cb, 'complete', okPayload);
      return okPayload;
    };
    // ADR-037: 预期领域失败（路径/只读/不存在等 wx 契约拒绝）以普通返回值
    // 走 fail/complete 回调通道，不经 catch；非预期异常直接原样上抛。
    const issueFs = (issue) => ({ fail: fsError('', issue.msg, issue.code) });
    const failFs = (api, msg, code) => issueFs({ msg, code });
    const okFs = (okPayload) => ({ fail: null, okPayload });
    const deliverFs = (cb, outcome) => {
      if (outcome.fail) {
        outcome.fail.errMsg = `${cb.api}:fail ${outcome.fail.errMsg.slice(6)}`;
        return done(cb, outcome.fail);
      }
      return done(cb, null, { ...outcome.okPayload, errMsg: `${cb.api}:ok` });
    };
    // M832: FS 写侧补齐共享核心——appendFileSync/mkdirSync/rmdirSync/
    // copyFile(Sync)/rename(Sync)/truncate(Sync)/saveFileSync/getFileInfoSync
    // 及 async copyFile/rename/truncate。核心返回领域错误记录 { msg, code }
    // 或 null（不抛异常）；package 只读守卫双面同口径。
    const coreErr = (msg, code) => ({ msg, code });
    // sync 包装：把核心返回的 { msg, code } 转成 `<api>:fail <msg>` 错误对象，
    // 保留 UPPER_SNAKE code/errCode，并以 cause 链到核心错误记录构造的 Error。
    const syncFail = (api, issue) => {
      const cause = new Error(issue.msg);
      cause.errCode = issue.code;
      const err = new Error(`${api}:fail ${issue.msg}`);
      err.code = issue.code;
      err.errCode = issue.code;
      err.cause = cause;
      return err;
    };
    // 官方 sync 签名第二参为 boolean recursive（mkdirSync/rmdirSync），
    // 对象形 {recursive:true} 一并接受（垫片放宽，双面同口径）。
    const isRecursiveOpt = (v) => v === true || (isPlainObject(v) && v.recursive === true);
    // 目标位于包子树内（包文件本身、包文件祖先目录、或包文件同目录之下）
    // 均按只读拒绝——exact membership 之外的落点同样不许写入包树。
    const isPackageSubtree = (p) => {
      // M863 round-2: p and every pk are canonical keys now, so an absolute
      // or scheme-prefixed spelling of a package path lands on the same key
      // as the canonical one and this guard fires identically. The root key
      // '.' is never a package subtree by itself, but a file inside a package
      // directory still is (pk === p / prefix arms below).
      for (const pk of self._packageFiles) {
        if (pk === p || (p !== '.' && pk.startsWith(p + '/')) || p.startsWith(`${dirnamePosix(pk)}/`)) return true;
      }
      return false;
    };
    const appendBytesCore = (p, add) => {
      if (self._packageFiles.has(p)) return coreErr(`cannot append to package file ${p}`, 'WX_SHIM_PACKAGE_READONLY');
      // M863: M832-r2/r3 guarded copy/rename destinations inside the package
      // tree; plain write/append of a NEW path there must refuse too, or the
      // read-only namespace gains writable/readable files. Existing-dir
      // refusal mirrors copy/rename cross-kind guards (WX_SHIM_IS_DIRECTORY).
      if (isPackageSubtree(p)) return coreErr(`cannot append into package directory ${p}`, 'WX_SHIM_PACKAGE_READONLY');
      if (self._dirs.has(p)) return coreErr(`cannot append to directory ${p}`, 'WX_SHIM_IS_DIRECTORY');
      const prev = self._files.has(p) ? toUint8Array(self._files.get(p)) : new Uint8Array(0);
      const merged = new Uint8Array(prev.length + add.length);
      merged.set(prev, 0); merged.set(add, prev.length);
      self._files.set(p, merged);
      self._addParentDirs(p);
      return null;
    };
    const lookupWritableFile = (p) => {
      const hit = self._lookup(p);
      if (!hit.found) return { err: coreErr(`no such file ${p}`, 'WX_SHIM_FILE_NOT_FOUND') };
      if (hit.packageOnly) return { err: coreErr(`package file ${p} has no seeded bytes`, 'WX_SHIM_PACKAGE_READONLY') };
      return { hit };
    };
    const copyEntryCore = (srcP, dstP) => {
      if (self._packageFiles.has(dstP) || isPackageSubtree(dstP)) return coreErr(`cannot overwrite package file ${dstP}`, 'WX_SHIM_PACKAGE_READONLY');
      if (self._dirs.has(srcP)) return coreErr(`cannot copy directory ${srcP}`, 'WX_SHIM_IS_DIRECTORY');
      const looked = lookupWritableFile(srcP);
      if (looked.err) return looked.err;
      if (self._dirs.has(dstP)) return coreErr(`cannot copy file onto directory ${dstP}`, 'WX_SHIM_IS_DIRECTORY');
      self._files.set(dstP, copyBytes(looked.hit.value));
      self._addParentDirs(dstP);
      return null;
    };
    const renameEntryCore = (oldP, newP) => {
      // M863 round-3: the canonical root '.' exists by definition and can
      // never be renamed away (nor materialized as a file) — renaming it
      // would strand every root spelling on a missing key.
      if (oldP === '.') return coreErr(`cannot rename directory ${oldP}`, 'WX_SHIM_IS_DIRECTORY');
      if (oldP === newP) {
        if (self._files.has(oldP) || self._dirs.has(oldP)) return null;
        return coreErr(`no such file ${oldP}`, 'WX_SHIM_FILE_NOT_FOUND');
      }
      // rev-m863-1r9l P2-1: a directory moved ONTO the root is a merge onto
      // '.' — the dir-move key construction ('.' + suffix) strands every
      // child on unreachable './...' keys that readdir lists but no path
      // spelling can read. Refuse it like the file-onto-directory arm;
      // the source tree stays put.
      if (newP === '.') return coreErr(`cannot rename ${oldP} onto directory ${newP}`, 'WX_SHIM_IS_DIRECTORY');
      if (self._packageFiles.has(oldP)) return coreErr(`cannot rename package file ${oldP}`, 'WX_SHIM_PACKAGE_READONLY');
      // M832-r3: 包含包文件的源目录改名同样拒绝——否则种子字节
      // 随目录迁出只读命名空间后可在新路径被覆盖（与目标侧
      // isPackageSubtree、removeDirCore 的包子项拒绝镜像）。
      if ([...self._packageFiles].some((pk) => pk.startsWith(oldP + '/'))) return coreErr(`cannot rename directory containing package file ${oldP}`, 'WX_SHIM_PACKAGE_READONLY');
      if (self._packageFiles.has(newP)) return coreErr(`cannot overwrite package file ${newP}`, 'WX_SHIM_PACKAGE_READONLY');
      if (isPackageSubtree(newP)) return coreErr(`cannot rename into package directory ${newP}`, 'WX_SHIM_PACKAGE_READONLY');
      if (newP.startsWith(oldP + '/')) return coreErr(`cannot rename ${oldP} into its own subtree ${newP}`, 'WX_SHIM_INVALID_ARGUMENT');
      const srcIsFile = self._files.has(oldP);
      const srcIsDir = self._dirs.has(oldP);
      if (!srcIsFile && !srcIsDir) return coreErr(`no such file ${oldP}`, 'WX_SHIM_FILE_NOT_FOUND');
      if (srcIsFile && self._dirs.has(newP)) return coreErr(`cannot rename file ${oldP} onto directory ${newP}`, 'WX_SHIM_IS_DIRECTORY');
      if (srcIsDir && self._files.has(newP)) return coreErr(`cannot rename directory ${oldP} onto file ${newP}`, 'WX_SHIM_NOT_DIRECTORY');
      if (srcIsFile) {
        self._files.set(newP, self._files.get(oldP));
        self._files.delete(oldP);
        self._addParentDirs(newP);
        return null;
      }
      if (self._dirs.has(oldP)) {
        const prefix = oldP + '/';
        for (const f of [...self._files.keys()]) {
          if (f.startsWith(prefix)) { self._files.set(newP + f.slice(oldP.length), self._files.get(f)); self._files.delete(f); }
        }
        for (const d of [...self._dirs]) {
          if (d === oldP || d.startsWith(prefix)) { self._dirs.delete(d); self._dirs.add(newP + d.slice(oldP.length)); }
        }
        self._addParentDirs(newP + '/_');
        return null;
      }
      return coreErr(`no such file ${oldP}`, 'WX_SHIM_FILE_NOT_FOUND');
    };
    const truncateEntryCore = (p, offset) => {
      const off = offset === undefined ? 0 : offset;
      if (typeof off !== 'number' || !Number.isInteger(off) || off < 0) {
        return coreErr(`offset must be a non-negative integer, got ${String(offset)}`, 'WX_SHIM_INVALID_ARGUMENT');
      }
      if (self._packageFiles.has(p) || isPackageSubtree(p)) return coreErr(`cannot truncate package file ${p}`, 'WX_SHIM_PACKAGE_READONLY');
      // M863: truncating a directory must not silently materialize it as a file.
      if (self._dirs.has(p)) return coreErr(`cannot truncate directory ${p}`, 'WX_SHIM_IS_DIRECTORY');
      const looked = lookupWritableFile(p);
      if (looked.err) return looked.err;
      const cur = toUint8Array(looked.hit.value);
      const next = new Uint8Array(off);
      next.set(cur.subarray(0, Math.min(off, cur.length)));
      self._files.set(p, next);
      return null;
    };
    const removeDirCore = (p, recursive) => {
      // M863 round-3: the canonical root '.' is permanent (like the seeded
      // user-data root) — removing it would strand every root spelling.
      if (p === '.') return coreErr(`cannot remove directory ${p}`, 'WX_SHIM_IS_DIRECTORY');
      if (!self._dirs.has(p)) return coreErr(`no such directory ${p}`, 'WX_SHIM_DIR_NOT_FOUND');
      const prefix = p + '/';
      const hasPackageChild = [...self._packageFiles].some((pk) => pk.startsWith(prefix));
      if (hasPackageChild) return coreErr(`directory not empty ${p}`, 'WX_SHIM_DIR_NOT_EMPTY');
      const childFiles = [...self._files.keys()].filter((f) => f.startsWith(prefix));
      const childDirs = [...self._dirs].filter((d) => d !== p && d.startsWith(prefix));
      if (!recursive && (childFiles.length > 0 || childDirs.length > 0)) return coreErr(`directory not empty ${p}`, 'WX_SHIM_DIR_NOT_EMPTY');
      if (recursive) {
        for (const f of childFiles) self._files.delete(f);
        for (const d of childDirs) self._dirs.delete(d);
      }
      self._dirs.delete(p);
      // M863 round-2: removing the seeded user-data root itself would strand
      // saveFile (it writes USER_DATA_PATH/<name> unconditionally). The root
      // exists by definition, so it comes back immediately after removal —
      // matches the constructor seeding that restored the canonical flow.
      const udpKey = normalizePath(self._userDataPath);
      if (udpKey && udpKey !== '.' && (p === '.' || udpKey === p || udpKey.startsWith(p + '/'))) {
        self._dirs.add(udpKey);
        self._addParentDirs(udpKey + '/_');
      }
      return null;
    };
    const saveEntryCore = (tempP) => {
      if (self._packageFiles.has(tempP) || isPackageSubtree(tempP)) return { err: coreErr(`cannot save package file ${tempP}`, 'WX_SHIM_PACKAGE_READONLY') };
      if (self._dirs.has(tempP)) return { err: coreErr(`cannot save directory ${tempP}`, 'WX_SHIM_IS_DIRECTORY') };
      const looked = lookupWritableFile(tempP);
      if (looked.err) return { err: looked.err };
      const saved = `${self._userDataPath}/${basenamePosix(tempP)}`;
      self._files.set(normalizePath(saved), copyBytes(looked.hit.value));
      self._addParentDirs(normalizePath(saved));
      return { saved };
    };
    const managerOf = {
      readFile(opts) {
        const o = isPlainObject(opts) ? opts : {};
        const cb = callbacks(o, 'readFile');
        const badPath = fsPathIssue(o.filePath, 'readFile');
        if (badPath) return deliverFs(cb, issueFs(badPath));
        const p = normalizePath(o.filePath);
        if (self._dirs.has(p)) return deliverFs(cb, failFs('readFile', `cannot read directory ${p}`, 'WX_SHIM_IS_DIRECTORY'));
        const hit = self._lookup(p);
        if (!hit.found) return deliverFs(cb, failFs('readFile', `no such file ${p}`, 'WX_SHIM_FILE_NOT_FOUND'));
        if (hit.packageOnly) return deliverFs(cb, failFs('readFile', `package file ${p} is read-only via packageFiles; seed files map to read bytes`, 'WX_SHIM_PACKAGE_READONLY'));
        const bytes = toUint8Array(hit.value);
        if (o.encoding) return deliverFs(cb, okFs({ data: bytesToString(bytes, o.encoding) }));
        // copyBytes: a fresh plain-Uint8Array buffer (never a pooled Buffer
        // slice, whose .buffer is the whole 8 KiB pool).
        return deliverFs(cb, okFs({ data: copyBytes(bytes).buffer }));
      },
      readFileSync(filePath, encoding) {
        assertFsPath(filePath, 'readFileSync');
        const p = normalizePath(filePath);
        if (self._dirs.has(p)) throw Object.assign(new Error(`readFileSync:fail cannot read directory ${p}`), { errCode: 'WX_SHIM_IS_DIRECTORY' });
        const hit = self._lookup(p);
        if (!hit.found) throw Object.assign(new Error(`readFileSync:fail no such file ${p}`), { errCode: 'WX_SHIM_FILE_NOT_FOUND' });
        if (hit.packageOnly) throw Object.assign(new Error(`readFileSync:fail package file ${p} has no seeded bytes`), { errCode: 'WX_SHIM_PACKAGE_READONLY' });
        const bytes = toUint8Array(hit.value);
        if (encoding) return bytesToString(bytes, encoding);
        return copyBytes(bytes);
      },
      writeFile(opts) {
        const o = isPlainObject(opts) ? opts : {};
        const cb = callbacks(o, 'writeFile');
        const badPath = fsPathIssue(o.filePath, 'writeFile');
        if (badPath) return deliverFs(cb, issueFs(badPath));
        const p = normalizePath(o.filePath);
        if (self._packageFiles.has(p)) return deliverFs(cb, failFs('writeFile', `cannot overwrite package file ${p}`, 'WX_SHIM_PACKAGE_READONLY'));
        // M863: package-subtree creation + directory overwrite guards
        // (mirror appendBytesCore / copyFile cross-kind guards).
        if (isPackageSubtree(p)) return deliverFs(cb, failFs('writeFile', `cannot write into package directory ${p}`, 'WX_SHIM_PACKAGE_READONLY'));
        if (self._dirs.has(p)) return deliverFs(cb, failFs('writeFile', `cannot write to directory ${p}`, 'WX_SHIM_IS_DIRECTORY'));
        const bytes = typeof o.data === 'string' ? stringToBytes(o.data, o.encoding) : copyBytes(o.data);
        self._files.set(p, bytes);
        self._addParentDirs(p);
        return deliverFs(cb, okFs({}));
      },
      writeFileSync(filePath, data, encoding) {
        assertFsPath(filePath, 'writeFileSync');
        const p = normalizePath(filePath);
        if (self._packageFiles.has(p)) throw Object.assign(new Error(`writeFileSync:fail cannot overwrite package file ${p}`), { errCode: 'WX_SHIM_PACKAGE_READONLY' });
        if (isPackageSubtree(p)) throw Object.assign(new Error(`writeFileSync:fail cannot write into package directory ${p}`), { errCode: 'WX_SHIM_PACKAGE_READONLY' });
        if (self._dirs.has(p)) throw Object.assign(new Error(`writeFileSync:fail cannot write to directory ${p}`), { errCode: 'WX_SHIM_IS_DIRECTORY' });
        const bytes = typeof data === 'string' ? stringToBytes(data, encoding) : copyBytes(data);
        self._files.set(p, bytes);
        self._addParentDirs(p);
      },
      access(opts) {
        const o = isPlainObject(opts) ? opts : {};
        const cb = callbacks(o, 'access');
        // M1212: 与 sync 面同口径——缺失/空/非字符串/含 NUL 路径走 fail
        // 回调（WX_SHIM_INVALID_PATH），不再 String() 拼起来查到根目录假成功。
        const badPath = fsPathIssue(o.filePath, 'access');
        if (badPath) return deliverFs(cb, issueFs(badPath));
        const p = normalizePath(o.filePath);
        if (self._lookup(p).found || self._dirs.has(p)) return deliverFs(cb, okFs({}));
        return deliverFs(cb, failFs('access', `no such file ${p}`, 'WX_SHIM_FILE_NOT_FOUND'));
      },
      accessSync(filePath) {
        const p = normalizePath(assertFsPath(filePath, 'accessSync'));
        if (!self._lookup(p).found && !self._dirs.has(p)) throw Object.assign(new Error(`accessSync:fail no such file ${p}`), { errCode: 'WX_SHIM_FILE_NOT_FOUND' });
      },
      mkdir(opts) {
        const o = isPlainObject(opts) ? opts : {};
        const cb = callbacks(o, 'mkdir');
        const badPath = fsPathIssue(o.dirPath, 'mkdir');
        if (badPath) return deliverFs(cb, issueFs(badPath));
        const p = normalizePath(o.dirPath);
        if (isPackageSubtree(p)) return deliverFs(cb, failFs('mkdir', `cannot create directory in package directory ${p}`, 'WX_SHIM_PACKAGE_READONLY'));
        if ((self._dirs.has(p) || self._files.has(p)) && o.recursive !== true) {
          return deliverFs(cb, failFs('mkdir', `directory already exists ${p}`, 'WX_SHIM_DIR_EXISTS'));
        }
        // M863: non-recursive mkdir requires an existing parent (real wx
        // fails instead of synthesizing intermediates); recursive:true is
        // the only form that may create the whole chain.
        if (o.recursive !== true) {
          const parent = dirnamePosix(p);
          if (parent !== '.' && !self._dirs.has(parent)) {
            return deliverFs(cb, failFs('mkdir', `parent directory does not exist ${parent}`, 'WX_SHIM_DIR_NOT_FOUND'));
          }
        }
        self._dirs.add(p);
        self._addParentDirs(p + '/_');
        return deliverFs(cb, okFs({}));
      },
      rmdir(opts) {
        const o = isPlainObject(opts) ? opts : {};
        const cb = callbacks(o, 'rmdir');
        const badPath = fsPathIssue(o.dirPath, 'rmdir');
        if (badPath) return deliverFs(cb, issueFs(badPath));
        const issue = removeDirCore(normalizePath(o.dirPath), o.recursive === true);
        return deliverFs(cb, issue ? issueFs(issue) : okFs({}));
      },
      rmdirSync(dirPath, opts) {
        assertFsPath(dirPath, 'rmdirSync');
        const recursive = isRecursiveOpt(opts);
        const issue = removeDirCore(normalizePath(dirPath), recursive);
        if (issue) throw syncFail('rmdirSync', issue);
      },
      // M832: mkdir 的 sync 双面（同 async 递归口径）。
      mkdirSync(dirPath, opts) {
        assertFsPath(dirPath, 'mkdirSync');
        const p = normalizePath(dirPath);
        if (isPackageSubtree(p)) throw syncFail('mkdirSync', coreErr(`cannot create directory in package directory ${p}`, 'WX_SHIM_PACKAGE_READONLY'));
        const recursive = isRecursiveOpt(opts);
        if ((self._dirs.has(p) || self._files.has(p)) && !recursive) {
          throw syncFail('mkdirSync', coreErr(`directory already exists ${p}`, 'WX_SHIM_DIR_EXISTS'));
        }
        if (!recursive) {
          const parent = dirnamePosix(p);
          if (parent !== '.' && !self._dirs.has(parent)) {
            throw syncFail('mkdirSync', coreErr(`parent directory does not exist ${parent}`, 'WX_SHIM_DIR_NOT_FOUND'));
          }
        }
        self._dirs.add(p);
        self._addParentDirs(p + '/_');
      },
      unlink(opts) {
        const o = isPlainObject(opts) ? opts : {};
        const cb = callbacks(o, 'unlink');
        const badPath = fsPathIssue(o.filePath, 'unlink');
        if (badPath) return deliverFs(cb, issueFs(badPath));
        const p = normalizePath(o.filePath);
        if (self._packageFiles.has(p)) return deliverFs(cb, failFs('unlink', `cannot unlink package file ${p}`, 'WX_SHIM_PACKAGE_READONLY'));
        if (self._dirs.has(p)) return deliverFs(cb, failFs('unlink', `cannot unlink directory ${p}`, 'WX_SHIM_IS_DIRECTORY'));
        if (!self._files.delete(p)) return deliverFs(cb, failFs('unlink', `no such file ${p}`, 'WX_SHIM_FILE_NOT_FOUND'));
        return deliverFs(cb, okFs({}));
      },
      unlinkSync(filePath) {
        assertFsPath(filePath, 'unlinkSync');
        const p = normalizePath(filePath);
        if (self._packageFiles.has(p)) throw Object.assign(new Error(`unlinkSync:fail cannot unlink package file ${p}`), { errCode: 'WX_SHIM_PACKAGE_READONLY' });
        if (self._dirs.has(p)) throw Object.assign(new Error(`unlinkSync:fail cannot unlink directory ${p}`), { errCode: 'WX_SHIM_IS_DIRECTORY' });
        if (!self._files.delete(p)) throw Object.assign(new Error(`unlinkSync:fail no such file ${p}`), { errCode: 'WX_SHIM_FILE_NOT_FOUND' });
      },
      readdir(opts) {
        const o = isPlainObject(opts) ? opts : {};
        const cb = callbacks(o, 'readdir');
        // M1212: 缺失 dirPath 仍默认根目录 '.'（保留既有放宽），但显式传
        // 非字符串/含 NUL 时走 fail 回调而非 String() 沉默拼错路径。
        const badPath = o.dirPath === undefined ? null : fsPathIssue(o.dirPath, 'readdir');
        if (badPath) return deliverFs(cb, issueFs(badPath));
        const p = o.dirPath === undefined ? '.' : normalizePath(o.dirPath);
        if (!self._dirs.has(p) && p !== '.') return deliverFs(cb, failFs('readdir', `no such directory ${p}`, 'WX_SHIM_DIR_NOT_FOUND'));
        const names = new Set();
        for (const f of self._files.keys()) {
          if (dirnamePosix(f) === p) names.add(basenamePosix(f));
        }
        for (const d of self._dirs) {
          if (d !== p && dirnamePosix(d) === p) names.add(basenamePosix(d));
        }
        for (const pk of self._packageFiles) {
          if (dirnamePosix(pk) === p) names.add(basenamePosix(pk));
        }
        return deliverFs(cb, okFs({ files: [...names].sort() }));
      },
      readdirSync(dirPath) {
        const p = normalizePath(assertFsPath(dirPath, 'readdirSync')) || '.';
        if (!self._dirs.has(p) && p !== '.') throw Object.assign(new Error(`readdirSync:fail no such directory ${p}`), { errCode: 'WX_SHIM_DIR_NOT_FOUND' });
        const names = new Set();
        for (const f of self._files.keys()) if (dirnamePosix(f) === p) names.add(basenamePosix(f));
        for (const d of self._dirs) {
          if (d !== p && dirnamePosix(d) === p) names.add(basenamePosix(d));
        }
        for (const pk of self._packageFiles) if (dirnamePosix(pk) === p) names.add(basenamePosix(pk));
        return [...names].sort();
      },
      stat(opts) {
        const o = isPlainObject(opts) ? opts : {};
        const cb = callbacks(o, 'stat');
        // M1212: 同步面 statSync 的 assertFsPath 口径下沉到 async 面。
        const badPath = fsPathIssue(o.path, 'stat');
        if (badPath) return deliverFs(cb, issueFs(badPath));
        const p = normalizePath(o.path);
        const hit = self._lookup(p);
        if (hit.found) {
          const size = hit.packageOnly ? 0 : toUint8Array(hit.value).byteLength;
          return deliverFs(cb, okFs({ stats: { size, mode: 0o100644, isDirectory: false, isFile: true, lastAccessedTime: 0, lastModifiedTime: 0, creationTime: 0 } }));
        }
        if (self._dirs.has(p)) return deliverFs(cb, okFs({ stats: { size: 0, mode: 0o40755, isDirectory: true, isFile: false, lastAccessedTime: 0, lastModifiedTime: 0, creationTime: 0 } }));
        return deliverFs(cb, failFs('stat', `no such file ${p}`, 'WX_SHIM_FILE_NOT_FOUND'));
      },
      statSync(pathArg) {
        const p = normalizePath(assertFsPath(pathArg, 'statSync'));
        const hit = self._lookup(p);
        // M832: 与 async stat 同形（mode/时间字段补齐，仍为垫片零值）。
        if (hit.found) return { size: hit.packageOnly ? 0 : toUint8Array(hit.value).byteLength, mode: 0o100644, isDirectory: false, isFile: true, lastAccessedTime: 0, lastModifiedTime: 0, creationTime: 0 };
        if (self._dirs.has(p)) return { size: 0, mode: 0o40755, isDirectory: true, isFile: false, lastAccessedTime: 0, lastModifiedTime: 0, creationTime: 0 };
        throw Object.assign(new Error(`statSync:fail no such file ${p}`), { errCode: 'WX_SHIM_FILE_NOT_FOUND' });
      },
      saveFile(opts) {
        const o = isPlainObject(opts) ? opts : {};
        const cb = callbacks(o, 'saveFile');
        const badPath = fsPathIssue(o.tempFilePath, 'saveFile');
        if (badPath) return deliverFs(cb, issueFs(badPath));
        const outcome = saveEntryCore(normalizePath(o.tempFilePath));
        return deliverFs(cb, outcome.err ? issueFs(outcome.err) : okFs({ savedFilePath: outcome.saved }));
      },
      saveFileSync(tempFilePath) {
        assertFsPath(tempFilePath, 'saveFileSync');
        const outcome = saveEntryCore(normalizePath(tempFilePath));
        if (outcome.err) throw syncFail('saveFileSync', outcome.err);
        return outcome.saved;
      },
      appendFile(opts) {
        const o = isPlainObject(opts) ? opts : {};
        const cb = callbacks(o, 'appendFile');
        const badPath = fsPathIssue(o.filePath, 'appendFile');
        if (badPath) return deliverFs(cb, issueFs(badPath));
        const add = typeof o.data === 'string' ? stringToBytes(o.data, o.encoding) : toUint8Array(o.data);
        const issue = appendBytesCore(normalizePath(o.filePath), add);
        return deliverFs(cb, issue ? issueFs(issue) : okFs({}));
      },
      appendFileSync(filePath, data, encoding) {
        assertFsPath(filePath, 'appendFileSync');
        const add = typeof data === 'string' ? stringToBytes(data, encoding) : toUint8Array(data);
        const issue = appendBytesCore(normalizePath(filePath), add);
        if (issue) throw syncFail('appendFileSync', issue);
      },
      // M832: copyFile/rename 的 async 双面（官方形态 opts.srcPath/destPath）。
      copyFile(opts) {
        const o = isPlainObject(opts) ? opts : {};
        const cb = callbacks(o, 'copyFile');
        const badSrc = fsPathIssue(o.srcPath, 'copyFile');
        if (badSrc) return deliverFs(cb, issueFs(badSrc));
        const badDst = fsPathIssue(o.destPath, 'copyFile');
        if (badDst) return deliverFs(cb, issueFs(badDst));
        const issue = copyEntryCore(normalizePath(o.srcPath), normalizePath(o.destPath));
        return deliverFs(cb, issue ? issueFs(issue) : okFs({}));
      },
      copyFileSync(srcPath, destPath) {
        assertFsPath(srcPath, 'copyFileSync');
        assertFsPath(destPath, 'copyFileSync');
        const issue = copyEntryCore(normalizePath(srcPath), normalizePath(destPath));
        if (issue) throw syncFail('copyFileSync', issue);
      },
      rename(opts) {
        const o = isPlainObject(opts) ? opts : {};
        const cb = callbacks(o, 'rename');
        const badOld = fsPathIssue(o.oldPath, 'rename');
        if (badOld) return deliverFs(cb, issueFs(badOld));
        const badNew = fsPathIssue(o.newPath, 'rename');
        if (badNew) return deliverFs(cb, issueFs(badNew));
        const issue = renameEntryCore(normalizePath(o.oldPath), normalizePath(o.newPath));
        return deliverFs(cb, issue ? issueFs(issue) : okFs({}));
      },
      renameSync(oldPath, newPath) {
        assertFsPath(oldPath, 'renameSync');
        assertFsPath(newPath, 'renameSync');
        const issue = renameEntryCore(normalizePath(oldPath), normalizePath(newPath));
        if (issue) throw syncFail('renameSync', issue);
      },
      truncate(opts) {
        const o = isPlainObject(opts) ? opts : {};
        const cb = callbacks(o, 'truncate');
        const badPath = fsPathIssue(o.filePath, 'truncate');
        if (badPath) return deliverFs(cb, issueFs(badPath));
        const issue = truncateEntryCore(normalizePath(o.filePath), o.length);
        return deliverFs(cb, issue ? issueFs(issue) : okFs({}));
      },
      truncateSync(filePath, length) {
        assertFsPath(filePath, 'truncateSync');
        const issue = truncateEntryCore(normalizePath(filePath), length);
        if (issue) throw syncFail('truncateSync', issue);
      },
      getFileInfo(opts) {
        const o = isPlainObject(opts) ? opts : {};
        const cb = callbacks(o, 'getFileInfo');
        // M1212: 同步面 getFileInfoSync 的 assertFsPath 口径下沉到 async 面。
        const badPath = fsPathIssue(o.filePath, 'getFileInfo');
        if (badPath) return deliverFs(cb, issueFs(badPath));
        const p = normalizePath(o.filePath);
        if (self._dirs.has(p)) return deliverFs(cb, failFs('getFileInfo', `cannot get file info for directory ${p}`, 'WX_SHIM_IS_DIRECTORY'));
        const hit = self._lookup(p);
        if (!hit.found) return deliverFs(cb, failFs('getFileInfo', `no such file ${p}`, 'WX_SHIM_FILE_NOT_FOUND'));
        return deliverFs(cb, okFs({ size: hit.packageOnly ? 0 : toUint8Array(hit.value).byteLength, digest: '' }));
      },
      getFileInfoSync(filePath) {
        assertFsPath(filePath, 'getFileInfoSync');
        const p = normalizePath(filePath);
        if (self._dirs.has(p)) throw Object.assign(new Error(`getFileInfoSync:fail cannot get file info for directory ${p}`), { errCode: 'WX_SHIM_IS_DIRECTORY' });
        const hit = self._lookup(p);
        if (!hit.found) throw Object.assign(new Error(`getFileInfoSync:fail no such file ${p}`), { errCode: 'WX_SHIM_FILE_NOT_FOUND' });
        const size = hit.packageOnly ? 0 : toUint8Array(hit.value).byteLength;
        return { size, digest: '' };
      },
    };
    this._manager = managerOf;
    return this._manager;
  }
  // 供 wx-env 内部解析图片/子包文件时查询
  hasFile(p) { return this._lookup(normalizePath(p)).found; }
  listFiles() { return [...this._files.keys()].sort(); }
}

function toUint8Array(v) {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (typeof v === 'string') return stringToBytes(v);
  throw new WxShimError('shim file value must be Uint8Array/ArrayBuffer/string', 'WX_SHIM_INVALID_FILE_VALUE');
}

// M1212: detached copy of a view's bytes into a fresh plain Uint8Array.
// toUint8Array returns the caller's own view (or a view over the caller's
// buffer), and Buffer#slice shares memory, so storing/returning those
// references let caller-side mutation rewrite shim state after the fact
// (and, for pooled Buffers, leak an 8 KiB pool buffer via `.buffer`).
// Every FS store/read boundary now goes through this copy. SharedArrayBuffer
// is deliberately not handled (browser-safe); a view over one copies fine.
function copyBytes(v) {
  const src = toUint8Array(v);
  const out = new Uint8Array(src.byteLength);
  out.set(src);
  return out;
}

// M77 hot path: module-level base64 decode LUT (charCode -> sextet, -1 for
// padding/whitespace-skipped chars, -2 for '=').
const B64_LUT = (() => {
  const lut = new Int8Array(128).fill(-1);
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < alpha.length; i += 1) lut[alpha.charCodeAt(i)] = i;
  lut[0x3d] = -2; // '='
  return lut;
})();

function stringToBytes(s, encoding) {
  const enc = encoding === 'base64' ? 'base64' : 'utf8';
  if (enc === 'base64') {
    // 纯 JS base64 解码（不依赖宿主 TextDecoder/btoa）。
    // M77 hot path: single-pass LUT decode. Byte-identical to the previous
    // strip-whitespace + indexOf scan: whitespace chars are skipped,
    // unknown/non-ASCII chars are skipped (-1), '=' terminates the stream.
    const str = String(s);
    // Upper bound: 3 output bytes per 4 sextets; one pass exactly sized.
    const out = new Uint8Array((str.length * 3) >> 2);
    let n = 0;
    let val = 0; let bits = 0;
    for (let i = 0; i < str.length; i += 1) {
      const code = str.charCodeAt(i);
      if (code >= 128) continue;
      const idx = B64_LUT[code];
      if (idx === -2) break;
      if (idx < 0) continue;
      val = (val << 6) | idx; bits += 6;
      if (bits >= 8) { bits -= 8; out[n] = (val >> bits) & 0xff; n += 1; }
    }
    return n === out.length ? out : out.subarray(0, n);
  }
  // utf8 编码（纯 JS，codePoint 迭代）。
  // M77 hot path: direct pre-sized writes instead of a growing JS-number
  // array + Uint8Array.from gap. All-ASCII fast path (the overwhelmingly
  // common shim string) returns an exact-sized copy with no slicing waste.
  // Non-ASCII path over-allocates (worst case 3 bytes/char for BMP) then
  // slices to the true byte count; codePoint semantics (including lone
  // surrogates) are unchanged.
  const str = String(s);
  let ascii = true;
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) >= 0x80) { ascii = false; break; }
  }
  if (ascii) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i += 1) out[i] = str.charCodeAt(i);
    return out;
  }
  const out = new Uint8Array(str.length * 3);
  let n = 0;
  for (let i = 0; i < str.length; i += 1) {
    let cp = str.codePointAt(i);
    if (cp > 0xffff) i += 1; // consume the low surrogate too
    if (cp < 0x80) out[n++] = cp;
    else if (cp < 0x800) { out[n++] = 0xc0 | (cp >> 6); out[n++] = 0x80 | (cp & 63); }
    else if (cp < 0x10000) { out[n++] = 0xe0 | (cp >> 12); out[n++] = 0x80 | ((cp >> 6) & 63); out[n++] = 0x80 | (cp & 63); }
    else { out[n++] = 0xf0 | (cp >> 12); out[n++] = 0x80 | ((cp >> 10) & 63); out[n++] = 0x80 | ((cp >> 4) & 63); out[n++] = 0x80 | (cp & 63); }
  }
  return n === out.length ? out : out.subarray(0, n);
}

function bytesToString(bytes, encoding) {
  const enc = encoding === 'base64' ? 'base64' : 'utf8';
  if (enc === 'base64') {
    const lut = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    // M77 hot path: collect 4-char groups in an array, join once, instead
    // of repeated += rope growth. Group math is unchanged.
    const parts = [];
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i]; const b = i + 1 < bytes.length ? bytes[i + 1] : 0; const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
      parts.push(
        lut[a >> 2],
        lut[((a & 3) << 4) | (b >> 4)],
        i + 1 < bytes.length ? lut[((b & 15) << 2) | (c >> 2)] : '=',
        i + 2 < bytes.length ? lut[(c & 15) | (a & 3)] : '=',
      );
    }
    return parts.join('');
  }
  // M77 hot path: accumulate code units in a plain array and build the
  // string in bounded chunks with String.fromCharCode(...chunk) instead of
  // repeated += concatenation. Chunking (8192 units) keeps the spread
  // argument count far below engine stack limits for large inputs; the
  // lenient decode arms (short lead bytes falling through to U+FFFD) and
  // the fromCodePoint-equivalent 4-byte handling are unchanged.
  const chunks = [];
  let chunk = [];
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    if (b < 0x80) { chunk.push(b); i += 1; }
    else if ((b & 0xe0) === 0xc0 && i + 1 < bytes.length) {
      chunk.push(((b & 0x1f) << 6) | (bytes[i + 1] & 63)); i += 2;
    } else if ((b & 0xf0) === 0xe0 && i + 2 < bytes.length) {
      chunk.push(((b & 0x0f) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63)); i += 3;
    } else if ((b & 0xf8) === 0xf0 && i + 3 < bytes.length) {
      const cp = ((b & 0x07) << 18) | ((bytes[i + 1] & 63) << 12) | ((bytes[i + 2] & 63) << 6) | (bytes[i + 3] & 63);
      // fromCodePoint-equivalent: one unit below U+10000, a surrogate pair
      // at/above it (the original pushed cp via fromCodePoint directly).
      if (cp < 0x10000) chunk.push(cp);
      else { const v = cp - 0x10000; chunk.push(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff)); }
      i += 4;
    } else { chunk.push(0xfffd); i += 1; }
    if (chunk.length >= 8192) { chunks.push(String.fromCharCode(...chunk)); chunk = []; }
  }
  if (chunk.length > 0) chunks.push(String.fromCharCode(...chunk));
  return chunks.join('');
}

// ---------------------------------------------------------------------------
// createWxEnv
// ---------------------------------------------------------------------------

export function createWxEnv(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createWxEnv: options must be a plain object');
  const systemInfo = mergeSystemInfo(DEFAULT_SYSTEM_INFO, options.systemInfo);
  validateSystemInfo(systemInfo, 'createWxEnv systemInfo');
  const menuButton = validateMenuButton(
    options.menuButton !== undefined ? options.menuButton : DEFAULT_MENU_BUTTON,
    'createWxEnv menuButton',
  );
  const schedule = typeof options.schedule === 'function'
    ? options.schedule
    : (typeof queueMicrotask === 'function'
      ? (fn) => { queueMicrotask(fn); }
      : (fn) => { Promise.resolve().then(fn); });
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const rafIdGen = (() => { let n = 0; return () => { n += 1; return n; }; })();
  const rafQueue = new Map();

  const ctxState = {
    created: 0,
    byType: {},
  };

  function defaultCreateContext(canvas, type) {
    ctxState.created += 1;
    ctxState.byType[type] = (ctxState.byType[type] || 0) + 1;
    const ctx = {
      canvas,
      _type: type,
    };
    // 2d 最小面；measureText 为近似公式（每字符 0.6em），非真实字体度量。
    // font 是 accessor：与浏览器一致，写合法 <size>px <family> 时把解析出的
    // size 同步到 shim 自有 fontSize（measureText 只读 fontSize），写不合法
    // 则忽略（保持旧 font/fontSize），真实 canvas font 解析的无效写同样被吞。
    // 无效写判定刻意宽松（只认 size>0）：字体名合法性不由本 shim 裁决。
    let _font = '';
    let _fontSize = 16;
    const parseFontSize = (value) => {
      if (typeof value !== 'string') return null;
      const m = value.match(/(\d+(?:\.\d+)?)px/i);
      const n = m ? Number(m[1]) : NaN;
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    Object.defineProperty(ctx, 'font', {
      enumerable: true,
      configurable: true,
      get() { return _font; },
      set(v) {
        const size = parseFontSize(v);
        if (size === null) return;
        _font = String(v);
        _fontSize = size;
        ctx.fontSize = size;
      },
    });
    Object.defineProperty(ctx, 'fontSize', {
      enumerable: true,
      configurable: true,
      get() { return _fontSize; },
      set(v) {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) return;
        _fontSize = n;
      },
    });
    // M803: letterSpacing/wordSpacing 数值层（px）。accessor 定义在下方状态
    // 初始化处；measureText 只读数值层，写非法值（非 px 字符串/非有限数）
    // 按浏览器形态忽略，保持旧值。0.6em 近似不变，仅叠加 spacing 增量。
    let _letterSpacingPx = 0;
    let _wordSpacingPx = 0;
    const parseSpacingPx = (v) => {
      if (typeof v === 'number') return Number.isFinite(v) ? v : null;
      if (typeof v !== 'string') return null;
      const m = v.trim().match(/^([+-]?\d+(?:\.\d+)?)px$/i);
      return m ? Number(m[1]) : null;
    };
    ctx.measureText = (text) => {
      const s = String(text === null || text === undefined ? '' : text);
      const fontSize = ctx.fontSize;
      let w = s.length * fontSize * 0.6;
      if (s.length > 0) {
        // M77 hot path: count U+0020 without allocating a split() array
        // (identical count: split(' ').length - 1 === space occurrences).
        let spaces = 0;
        for (let i = 0; i < s.length; i += 1) {
          if (s.charCodeAt(i) === 0x20) spaces += 1;
        }
        w += _letterSpacingPx * s.length + _wordSpacingPx * spaces;
      }
      return {
        width: w,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: w,
        actualBoundingBoxAscent: fontSize * 0.8,
        actualBoundingBoxDescent: fontSize * 0.2,
        fontBoundingBoxAscent: fontSize * 0.8,
        fontBoundingBoxDescent: fontSize * 0.2,
      };
    };
    ctx.fillStyle = '#000';
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 1;
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'miter';
    ctx.miterLimit = 10;
    ctx.lineDashOffset = 0;
    ctx.shadowBlur = 0;
    ctx.shadowColor = 'rgba(0, 0, 0, 0)';
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
    ctx.fontKerning = 'auto';
    ctx.fontVariantNumeric = 'normal';
    ctx.fontFeatureSettings = 'normal';
    ctx.textAlign = 'start';
    ctx.textBaseline = 'alphabetic';
    ctx.direction = 'ltr';
    ctx.fontStretch = 'normal';
    ctx.fontVariantCaps = 'normal';
    ctx.textRendering = 'auto';
    // M803: letterSpacing/wordSpacing accessor（字符串面 'Npx' 与数值层
    // 同步）。零值写回规范化为 '0px'；非法写忽略保持旧值。
    Object.defineProperty(ctx, 'letterSpacing', {
      enumerable: true,
      configurable: true,
      get() { return `${_letterSpacingPx}px`; },
      set(v) {
        const n = parseSpacingPx(v);
        if (n === null) return;
        _letterSpacingPx = n;
      },
    });
    Object.defineProperty(ctx, 'wordSpacing', {
      enumerable: true,
      configurable: true,
      get() { return `${_wordSpacingPx}px`; },
      set(v) {
        const n = parseSpacingPx(v);
        if (n === null) return;
        _wordSpacingPx = n;
      },
    });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'low';
    ctx.filter = 'none';
    // 真 save/restore 状态栈：快照全部可写绘制状态（含本 shim 的 fontSize）、
    // 当前变换矩阵与虚线列（拷贝语义），restore 按栈序还原；栈空时 restore 为 no-op
    // （与浏览器语义一致）。变换矩阵以 6 元数组 [a,b,c,d,e,f] 存取。
    // restore 时写 font 会顺带同步 fontSize，故 font 必须排在 fontSize 之前，
    // 使快照里的显式 fontSize 在恢复末步生效（直接写 fontSize 与经 font 派生
    // 两种形态都能原样还原）。
    const STATE_KEYS = [
      'font', 'fontSize', 'fillStyle', 'strokeStyle', 'lineWidth', 'globalAlpha',
      'globalCompositeOperation', 'lineCap', 'lineJoin', 'miterLimit', 'lineDashOffset',
      'shadowBlur', 'shadowColor', 'shadowOffsetX', 'shadowOffsetY', 'fontKerning', 'fontVariantNumeric', 'fontFeatureSettings',
      'textAlign', 'textBaseline', 'direction', 'fontStretch', 'fontVariantCaps',
      'textRendering', 'letterSpacing', 'wordSpacing', 'imageSmoothingEnabled',
      'imageSmoothingQuality', 'filter',
    ];
    let _transform = [1, 0, 0, 1, 0, 0];
    let _lineDash = [];
    const _stateStack = [];
    const snapshotState = () => {
      const props = {};
      for (const k of STATE_KEYS) props[k] = ctx[k];
      return { props, transform: _transform.slice(), lineDash: _lineDash.slice() };
    };
    ctx.save = () => { _stateStack.push(snapshotState()); };
    ctx.restore = () => {
      const s = _stateStack.pop();
      if (!s) return;
      for (const k of STATE_KEYS) ctx[k] = s.props[k];
      _transform = s.transform.slice();
      _lineDash = s.lineDash.slice();
    };
    const multiplyMatrix = (m, n) => [
      m[0] * n[0] + m[2] * n[1],
      m[1] * n[0] + m[3] * n[1],
      m[0] * n[2] + m[2] * n[3],
      m[1] * n[2] + m[3] * n[3],
      m[0] * n[4] + m[2] * n[5] + m[4],
      m[1] * n[4] + m[3] * n[5] + m[5],
    ];
    const finiteNumbers = (...values) => values.map((v) => Number(v)).every((v) => Number.isFinite(v));
    const makeDOMMatrixLike = (m) => ({
      a: m[0], b: m[1], c: m[2], d: m[3], e: m[4], f: m[5],
      toString() { return `matrix(${m[0]}, ${m[1]}, ${m[2]}, ${m[3]}, ${m[4]}, ${m[5]})`; },
    });
    ctx.translate = (x, y) => {
      if (!finiteNumbers(x, y)) return;
      _transform = multiplyMatrix(_transform, [1, 0, 0, 1, Number(x), Number(y)]);
    };
    ctx.rotate = (angle) => {
      if (!finiteNumbers(angle)) return;
      const t = Number(angle);
      const cos = Math.cos(t);
      const sin = Math.sin(t);
      _transform = multiplyMatrix(_transform, [cos, sin, -sin, cos, 0, 0]);
    };
    ctx.scale = (x, y) => {
      if (!finiteNumbers(x, y)) return;
      _transform = multiplyMatrix(_transform, [Number(x), 0, 0, Number(y), 0, 0]);
    };
    ctx.transform = (a, b, c, d, e, f) => {
      if (!finiteNumbers(a, b, c, d, e, f)) return;
      _transform = multiplyMatrix(_transform, [Number(a), Number(b), Number(c), Number(d), Number(e), Number(f)]);
    };
    ctx.setTransform = (...args) => {
      let m = null;
      if (args.length === 6 && finiteNumbers(...args)) {
        m = args.map(Number);
      } else if (args.length === 1 && args[0] && typeof args[0] === 'object') {
        const cand = [args[0].a, args[0].b, args[0].c, args[0].d, args[0].e, args[0].f];
        if (finiteNumbers(...cand)) m = cand.map(Number);
      }
      if (m) _transform = m;
    };
    ctx.resetTransform = () => { _transform = [1, 0, 0, 1, 0, 0]; };
    ctx.getTransform = () => makeDOMMatrixLike(_transform);
    ctx.setLineDash = (segments) => {
      if (segments === null || segments === undefined || typeof segments === 'string') return;
      if (typeof segments[Symbol.iterator] !== 'function') return;
      const next = Array.from(segments, (v) => Number(v));
      if (!next.every((v) => Number.isFinite(v))) return;
      // M863: 负段按浏览器语义整次忽略（Chrome 对负虚线段 no-op），
      // 旧垫片原样存入会让 getLineDash 回读出浏览器从不产生的形态。
      if (next.some((v) => v < 0)) return;
      _lineDash = next;
    };
    ctx.getLineDash = () => _lineDash.slice();
    const noop = () => undefined;
    for (const m of ['fillRect', 'strokeRect', 'clearRect', 'fillText', 'strokeText', 'beginPath', 'moveTo', 'lineTo', 'closePath', 'stroke', 'fill', 'rect', 'roundRect', 'ellipse', 'arc', 'arcTo', 'bezierCurveTo', 'quadraticCurveTo', 'drawImage', 'clip']) {
      ctx[m] = noop;
    }
    // hit-testing 在静态 shim 无路径像素可测：诚实返回 false（不伪造命中），
    // 而非 undefined 让调用方 `ctx.isPointInPath(...)` 当函数调用时崩。
    ctx.isPointInPath = () => false;
    ctx.isPointInStroke = () => false;
    ctx.getContextAttributes = () => ({ ...(canvas._contextAttrs || {}) });
    const blankImageData = (width, height) => ({
      data: new Uint8ClampedArray(width * height * 4),
      width,
      height,
      colorSpace: 'srgb',
    });
    ctx.createImageData = (...args) => {
      const [a, b] = args;
      if (a && typeof a === 'object' && a.data instanceof Uint8ClampedArray
        && Number.isInteger(a.width) && Number.isInteger(a.height) && a.width > 0 && a.height > 0) {
        // M863: 与 putImageData(M777 G2) 同口径——data 长度必须与
        // width*height*4 精确一致，旧垫片静默接受短缓冲造出残缺拷贝。
        if (a.data.length !== a.width * a.height * 4) {
          throw new WxShimError('2d.createImageData: ImageData dimensions do not match data length', 'WX_SHIM_INVALID_IMAGE_DATA');
        }
        // ImageData 形态：新缓冲拷贝源像素（不与源共享同一 data）。
        return { data: new Uint8ClampedArray(a.data), width: a.width, height: a.height, colorSpace: 'srgb' };
      }
      const width = Math.floor(Number(a) || 0);
      const height = Math.floor(Number(b) || 0);
      if (!(width > 0) || !(height > 0)) {
        throw new WxShimError('2d.createImageData: width/height must be positive integers', 'WX_SHIM_INVALID_IMAGE_DATA');
      }
      return blankImageData(width, height);
    };
    ctx.getImageData = (x, y, w, h) => {
      // M777: 与 createImageData 同口径——浏览器对非正整数 sw/sh 抛
      // IndexSizeError；垫片旧形态用 Math.max(0,...) 静默造 0 尺寸缓冲，
      // 调用方按正常 ImageData 读会误判。改为 fail-closed 抛错（x/y 忽略，
      // 静态垫片无像素可读，恒空缓冲；截断语义仍与浏览器一致）。
      const finite = (v) => typeof v === 'number' && Number.isFinite(v);
      if (!finite(w) || !finite(h) || Math.trunc(w) <= 0 || Math.trunc(h) <= 0) {
        throw new WxShimError('2d.getImageData: sw/sh must be positive integers', 'WX_SHIM_INVALID_IMAGE_DATA');
      }
      return blankImageData(Math.trunc(w), Math.trunc(h));
    };
    ctx.putImageData = (imageData) => {
      if (!imageData || !(imageData.data instanceof Uint8ClampedArray)) {
        throw new WxShimError('2d.putImageData: expected ImageData with Uint8ClampedArray data', 'WX_SHIM_INVALID_IMAGE_DATA');
      }
      // M777: data 长度必须与 width*height*4 精确一致（浏览器 IndexSizeError
      // 形态）；旧垫片只验类型、短缓冲静默通过会让编码路径误以为已写入。
      const { width, height } = imageData;
      if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0
        || imageData.data.length !== width * height * 4) {
        throw new WxShimError('2d.putImageData: ImageData dimensions do not match data length', 'WX_SHIM_INVALID_IMAGE_DATA');
      }
    };
    // M777 G5: 渐变/pattern 入参校验与浏览器同口径——坏坐标/坏 offset 抛
    // TypeError 而非静默造可用对象；addColorStop offset 越界亦抛。pattern
    // repetition 只认 repeat/repeat-x/repeat-y/no-repeat，非法值按规范
    // 返回 null 而非原样存入（旧形态存 'bogus' 会让 fillStyle=pattern 的
    // 调用方误以为合法）。坐标校验复用 transform 段的 finiteNumbers。
    const gradientError = (what) => new TypeError(`2d.${what}: invalid argument`);
    const makeGradient = (api, coords) => {
      if (!finiteNumbers(...coords)) throw gradientError(api);
      return {
        _stops: [],
        addColorStop(offset, color) {
          const o = Number(offset);
          if (!Number.isFinite(o) || o < 0 || o > 1) throw gradientError(`${api}.addColorStop`);
          if (color === undefined || color === null) throw gradientError(`${api}.addColorStop`);
          this._stops.push({ offset: o, color: String(color) });
          return undefined;
        },
      };
    };
    const PATTERN_REPETITIONS = new Set(['repeat', 'repeat-x', 'repeat-y', 'no-repeat']);
    const makePattern = (image, repetition) => {
      const rep = repetition === undefined ? 'repeat' : String(repetition);
      if (!PATTERN_REPETITIONS.has(rep)) return null;
      // M803 F3 收窄：null/undefined 图像按规范返回 null（旧形态造出虚假
      // pattern）；其余图像形状仍透传（静态 shim 无法解码，不伪造校验）。
      if (image === null || image === undefined) return null;
      return {
        image: image === undefined ? null : image,
        repetition: rep,
        setTransform: () => undefined,
      };
    };
    ctx.createLinearGradient = (x0, y0, x1, y1) => makeGradient('createLinearGradient', [x0, y0, x1, y1]);
    ctx.createRadialGradient = (x0, y0, x1, y1) => makeGradient('createRadialGradient', [x0, y0, x1, y1]);
    ctx.createConicGradient = (startAngle, x, y) => makeGradient('createConicGradient', [startAngle, x, y]);
    ctx.createPattern = (image, repetition) => makePattern(image, repetition);
    // M777 G3: webgl context 的 getContextAttributes 恒存在返回 {}（与
    // canvas.getContextAttributes 的 webgl 分支对齐；2d 已在上方定义）。
    if (type !== '2d') {
      ctx.getContextAttributes = () => ({});
    }
    // webgl 最小占位：常量定义与 getParameter 共用（不承诺渲染）。
    // 0x1F02 为 gl.VERSION；字符串经 gl.getParameter(gl.VERSION) 返回。
    ctx.VERSION = 0x1f02;
    ctx.VERSION_STRING = type === 'webgl2' ? 'WebGL 2.0 (audit-shim)' : 'WebGL 1.0 (audit-shim)';
    ctx.getParameter = (pname) => {
      if (pname === ctx.VERSION) return ctx.VERSION_STRING;
      return 0;
    };
    ctx.getExtension = () => null;
    ctx.isContextLost = () => false;
    ctx.viewport = noop;
    ctx.clear = noop;
    ctx.drawArrays = noop;
    ctx.drawElements = noop;
    ctx.createBuffer = () => ({ _shimBuffer: true });
    ctx.bindBuffer = noop;
    ctx.bufferData = noop;
    ctx.createProgram = () => ({ _shimProgram: true });
    ctx.createShader = () => ({ _shimShader: true });
    return ctx;
  }

  const createContext = typeof options.createContext === 'function' ? options.createContext : defaultCreateContext;

  const fs = new ShimFileSystem({ _systemInfo: systemInfo }, {
    files: options.files || {},
    packageFiles: options.packageFiles || [],
    userDataPath: options.userDataPath,
  });

  const listeners = new ListenerBag();
  // M777 G4: Storage 同步 kv 存储（内存 Map；值以 structured-clone 口径的
  // 深拷贝存取，调用方改动入参/回读不污染存储）。键限当前 env 实例，
  // dispose 后随 env 回收。undefined/null 值按真实 wx 语义：set 存入空串
  // 等价形态不伪造——本垫片统一走 JSON 往返克隆，非 JSON 值（函数/循环）
  // fail-closed 抛 WxShimError，不静默存空。
  const storageMap = new Map();
  // M1212: undefined slipped past the JSON guard (returned as-is) and was
  // stored as a present key whose sync read returned undefined — neither
  // the missing-key '' nor a JSON value. Undefined is now rejected like
  // functions/symbols/BigInt/bigint-cycles, before any Map mutation, which
  // keeps the sync/async surfaces and storageInfo accounting consistent.
  const isJsonLeaf = (v) => v === null || typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number';
  const isValidStorageValue = (v, ancestors = new Set(), inObject = false) => {
    if (isJsonLeaf(v)) return true;
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') return inObject;
    if (typeof v !== 'object' || ancestors.has(v)) return false;
    const next = new Set(ancestors);
    next.add(v);
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i += 1) {
        if (!isValidStorageValue(v[i], next, false)) return false;
      }
      return true;
    }
    if (!isPlainObject(v)) return false;
    for (const k of Object.keys(v)) {
      if (!isValidStorageValue(v[k], next, true)) return false;
    }
    return true;
  };
  const cloneStorageValue = (v) => {
    if (!isValidStorageValue(v)) {
      throw new WxShimError('wx storage: value must be JSON-serializable', 'WX_SHIM_INVALID_STORAGE');
    }
    let text;
    try {
      text = JSON.stringify(v);
    } catch (err) {
      throw typedCauseError('wx storage: value must be JSON-serializable', 'WX_SHIM_INVALID_STORAGE', err);
    }
    if (text === undefined) {
      throw new WxShimError('wx storage: value must be JSON-serializable', 'WX_SHIM_INVALID_STORAGE');
    }
    return JSON.parse(text);
  };
  const assertStorageKey = (key, api) => {
    if (typeof key !== 'string' || key.length === 0) {
      throw new WxShimError(`wx.${api}: key must be a non-empty string`, 'WX_SHIM_INVALID_STORAGE_KEY');
    }
    return key;
  };
  const storageCallback = (name, handler) => callbackApi(name, handler);
  // M803 F4: Storage 配额口径——currentSize = 全部 key + value JSON 文本的
  // UTF-8 字节数（KiB, 向上取整）。真机 wx 以 KiB 计且含键名；空存储为 0。
  // 旧形态恒 0 会让「已存多少」类消费者永远读到空。limitSize 仍 10240 KiB。
  const utf8ByteLength = (s) => stringToBytes(String(s)).length;
  // M77 hot path: getStorageInfoSync() (and its async twin) re-scanned every
  // key + re-encoded every value as UTF-8 on every call. Maintain the total
  // byte count incrementally — recomputed only when a key is set/removed/
  // cleared, from that key alone, via the same utf8ByteLength(JSON) formula
  // (so the reported currentSize is byte-identical to the full rescan).
  let storageBytesTotal = 0;
  // Per-entry byte sizes, cached at set time so overwrite/remove never
  // re-encodes the evicted value (matters when the old value is large).
  const storageEntryBytes = new Map();
  const storageValueBytes = (k, v) => utf8ByteLength(k) + utf8ByteLength(JSON.stringify(v === undefined ? null : v));
  const recomputeStorageBytes = () => {
    let bytes = 0;
    storageEntryBytes.clear();
    for (const [k, v] of storageMap) {
      const b = storageValueBytes(k, v);
      storageEntryBytes.set(k, b);
      bytes += b;
    }
    storageBytesTotal = bytes;
  };
  const storageCurrentSizeKiB = () => (storageBytesTotal === 0 ? 0 : Math.ceil(storageBytesTotal / 1024));

  // M77 hot path: values crossing the storage boundary used to be cloned by
  // JSON.stringify+JSON.parse on BOTH set and get (a full serialize+parse
  // round-trip per access). Values are already validated JSON-serializable
  // by cloneStorageValue before storage, so a structured deep copy of the
  // stored (plain JSON) value is byte-identical to the JSON round-trip for
  // every value this store can hold — and strictly cheaper (no string
  // intermediate). Reject-path semantics are unchanged (the validation call
  // below still runs and throws WX_SHIM_INVALID_STORAGE before any copy).
  const cloneJsonValue = (v) => {
    if (Array.isArray(v)) {
      const out = new Array(v.length);
      for (let i = 0; i < v.length; i += 1) out[i] = cloneJsonValue(v[i]);
      return out;
    }
    if (v !== null && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v)) {
        // `out['__proto__'] = v` would hit the Object.prototype setter
        // (silently dropping the entry and replacing the clone's prototype)
        // instead of creating the own data property the JSON round-trip
        // produces — stored values can legitimately carry own __proto__
        // keys via JSON.parse. Define those safely; plain assignment is
        // kept for every other key (hot path).
        if (k === '__proto__') {
          Object.defineProperty(out, k, {
            value: cloneJsonValue(v[k]),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else {
          out[k] = cloneJsonValue(v[k]);
        }
      }
      return out;
    }
    return v;
  };
  const storageInfoPayload = () => ({
    keys: [...storageMap.keys()].sort(),
    currentSize: storageCurrentSizeKiB(),
    limitSize: 10240,
  });
  const loadedSubpackages = new Set();
  const declaredSubpackages = new Map(); // name -> { root, independent }
  const declaredList = Array.isArray(options.subpackages) ? options.subpackages : [];
  for (const s of declaredList) {
    if (isPlainObject(s) && typeof s.name === 'string' && typeof s.root === 'string') {
      declaredSubpackages.set(s.name, { root: normalizePath(s.root), independent: s.independent === true });
    }
  }
  const fontRegistry = new Map(); // path -> family
  const imageRegistry = new Map(); // src -> { width, height }
  if (isPlainObject(options.images)) {
    for (const k of Object.keys(options.images)) {
      const v = options.images[k];
      if (isPlainObject(v)) imageRegistry.set(k, { width: Number(v.width) || 0, height: Number(v.height) || 0 });
    }
  }

  const env = {
    _systemInfo: systemInfo,
    _menuButton: menuButton,
    _schedule: schedule,
    _now: now,
    _createContext: (canvas, type) => {
      const ctx = createContext(canvas, type);
      if (!ctx || typeof ctx !== 'object') throw new WxShimError('createContext must return a context object', 'WX_SHIM_INVALID_CONTEXT');
      return ctx;
    },
    _resolveImage(src) {
      if (imageRegistry.has(src)) return { ok: true, ...imageRegistry.get(src) };
      const clean = src.split('?')[0].split('#')[0];
      if (clean.startsWith('data:')) {
        // data URI 形态只验语法，不解码像素。
        return { ok: true, width: 1, height: 1 };
      }
      if (isWebpPath(clean)) return { ok: false, reason: 'webp-not-supported' };
      if (fs.hasFile(clean)) {
        // 仅知存在性：尺寸未知时回 0（不伪造解码尺寸）。
        const reg = imageRegistry.get(clean);
        return { ok: true, width: reg ? reg.width : 0, height: reg ? reg.height : 0 };
      }
      // https 远程：shim 不联网，一律失败（fail-closed 的诚实形态）。
      return { ok: false, reason: 'not-found-or-remote' };
    },
    _fs: fs,
    _listeners: listeners,
    _loadedSubpackages: loadedSubpackages,
    _declaredSubpackages: declaredSubpackages,
    _fontRegistry: fontRegistry,
    _imageRegistry: imageRegistry,
    _ctxState: ctxState,
    _systemInfoRaw: () => clonePlain(systemInfo),
    _setSystemInfo(override) {
      const merged = mergeSystemInfo(systemInfo, override);
      validateSystemInfo(merged, 'setSystemInfo');
      env._systemInfo = merged;
      return clonePlain(merged);
    },
  };

  function unsupported(name) {
    return function wxUnsupported() {
      throw new WxShimUnsupportedError(name, `extend the shim explicitly or inject a real wx host for "${name}"`);
    };
  }

  function callbackApi(name, handler) {
    return function wxCallbackApi(opts) {
      const o = isPlainObject(opts) ? opts : {};
      const success = typeof o.success === 'function' ? o.success : null;
      const fail = typeof o.fail === 'function' ? o.fail : null;
      const complete = typeof o.complete === 'function' ? o.complete : null;
      const result = handler(o);
      if (result && result.fail) {
        if (fail) fail(result.fail);
        if (complete) complete(result.fail);
        return undefined;
      }
      const payload = result && typeof result === 'object' ? { ...result, errMsg: `${name}:ok` } : { errMsg: `${name}:ok` };
      if (success) success(payload);
      if (complete) complete(payload);
      return payload;
    };
  }

  function failPayload(api, msg, errCode) {
    return { fail: { errMsg: `${api}:fail ${msg}`, errCode } };
  }

  const wx = {
    env: Object.freeze({
      USER_DATA_PATH: fs._userDataPath,
    }),

    getSystemInfoSync() {
      return clonePlain(env._systemInfo);
    },
    getWindowInfo() {
      const s = env._systemInfo;
      return {
        pixelRatio: s.pixelRatio,
        screenWidth: s.screenWidth,
        screenHeight: s.screenHeight,
        windowWidth: s.windowWidth,
        windowHeight: s.windowHeight,
        statusBarHeight: s.statusBarHeight,
        safeArea: clonePlain(s.safeArea),
        language: s.language,
      };
    },
    getDeviceInfo() {
      const s = env._systemInfo;
      return { brand: s.brand, model: s.model, system: s.system, platform: s.platform, benchmarkLevel: s.benchmarkLevel };
    },
    getMenuButtonBoundingClientRect() {
      return { ...env._menuButton };
    },
    getLaunchOptionsSync() {
      return { scene: 1001, query: {}, referrerInfo: {} };
    },

    createCanvas() {
      // wx 语义：首次创建上屏画布，之后为离屏。本 shim 用 kind 区分供测试断言。
      const isFirst = !env._screenCanvasCreated;
      env._screenCanvasCreated = true;
      return new ShimCanvas(env, isFirst ? 'screen' : 'offscreen', {});
    },
    createOffscreenCanvas(opts) {
      const o = isPlainObject(opts) ? opts : {};
      return new ShimCanvas(env, 'offscreen', { width: o.width, height: o.height });
    },
    createImage() {
      const img = new ShimImage(env);
      // data URI 形态：真实 wx Image 对 data: 同样走异步；shim 保持一致异步。
      return img;
    },

    getFileSystemManager() {
      return fs.getFileSystemManager();
    },

    loadSubpackage: callbackApi('loadSubpackage', (o) => {
      const name = o.name;
      if (typeof name !== 'string' || !name) return failPayload('loadSubpackage', 'name required', 'WX_SHIM_INVALID_SUBPACKAGE');
      if (name === '__GAME__') {
        // 官方允许独立分包下载主包；shim 形态只记账不下载。
        loadedSubpackages.add('__GAME__');
        return {};
      }
      const decl = declaredSubpackages.get(name);
      if (!decl) {
        return failPayload('loadSubpackage', `unknown subpackage "${name}" (not declared in env options.subpackages)`, 'WX_SHIM_SUBPACKAGE_NOT_FOUND');
      }
      loadedSubpackages.add(name);
      return {};
    }),
    preDownloadSubpackage: callbackApi('preDownloadSubpackage', (o) => {
      const name = o.name;
      if (typeof name !== 'string' || !name) return failPayload('preDownloadSubpackage', 'name required', 'WX_SHIM_INVALID_SUBPACKAGE');
      // 只记账为已预下载，不算已加载执行（与官方「只下载不执行」形态对齐）。
      if (name !== '__GAME__' && !declaredSubpackages.has(name)) {
        return failPayload('preDownloadSubpackage', `unknown subpackage "${name}"`, 'WX_SHIM_SUBPACKAGE_NOT_FOUND');
      }
      env._predownloaded = env._predownloaded || new Set();
      env._predownloaded.add(name);
      return {};
    }),

    loadFont(pathArg) {
      // 官方形态：同步返回 family 字符串；失败返回 null（不抛）。
      const p = typeof pathArg === 'string' ? pathArg : '';
      if (!p) return null;
      if (isWebpPath(p)) return null;
      const has = fontRegistry.has(p) || fs.hasFile(p);
      if (!has) return null;
      if (!fontRegistry.has(p)) {
        fontRegistry.set(p, `audit-shim-font-${fontRegistry.size + 1}`);
      }
      return fontRegistry.get(p);
    },
    getTextLineHeight(opts) {
      const o = isPlainObject(opts) ? opts : {};
      if (typeof o.fontFamily !== 'string' || !o.fontFamily) {
        throw new WxShimError('wx.getTextLineHeight: fontFamily is required', 'WX_SHIM_INVALID_ARGUMENT');
      }
      if (typeof o.text !== 'string') {
        throw new WxShimError('wx.getTextLineHeight: text is required', 'WX_SHIM_INVALID_ARGUMENT');
      }
      const size = typeof o.fontSize === 'number' && Number.isFinite(o.fontSize) && o.fontSize > 0 ? o.fontSize : 16;
      // 粗粒度：自然行高近似 1.2em（只作校准样本，不作热路径度量；见 docs/07 §7.2A）。
      return Math.round(size * 1.2);
    },

    requestAnimationFrame(cb) {
      if (typeof cb !== 'function') throw new TypeError('wx.requestAnimationFrame: callback must be a function');
      const id = rafIdGen();
      rafQueue.set(id, cb);
      schedule(() => {
        if (!rafQueue.has(id)) return;
        rafQueue.delete(id);
        cb(now());
      });
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },

    onTouchStart(fn) { listeners.add('touchstart', fn); },
    onTouchMove(fn) { listeners.add('touchmove', fn); },
    onTouchEnd(fn) { listeners.add('touchend', fn); },
    onTouchCancel(fn) { listeners.add('touchcancel', fn); },
    onWindowResize(fn) { listeners.add('windowresize', fn); },
    onShow(fn) { listeners.add('show', fn); },
    onHide(fn) { listeners.add('hide', fn); },
    // M777 G4: off* 与 on* 对称（见 ListenerBag.remove 口径声明）。
    offTouchStart(fn) { listeners.remove('touchstart', fn); },
    offTouchMove(fn) { listeners.remove('touchmove', fn); },
    offTouchEnd(fn) { listeners.remove('touchend', fn); },
    offTouchCancel(fn) { listeners.remove('touchcancel', fn); },
    offWindowResize(fn) { listeners.remove('windowresize', fn); },
    offShow(fn) { listeners.remove('show', fn); },
    offHide(fn) { listeners.remove('hide', fn); },

    // M777 G4: Storage 同步面 + 异步回调面。真实 wx 语义：get*Sync 缺键
    // 返回 ''（空串）；set*Sync 存深拷贝；remove/clear 幂等。异步面走
    // callbackApi（success/fail/complete + errMsg:ok）与同步面同存底层 Map。
    getStorageSync(key) {
      assertStorageKey(key, 'getStorageSync');
      if (!storageMap.has(key)) return '';
      // M77: stored values are already validated plain JSON — copy directly
      // (JSON.parse(JSON.stringify(v)) would be identical but far pricier).
      return cloneJsonValue(storageMap.get(key));
    },
    setStorageSync(key, value) {
      assertStorageKey(key, 'setStorageSync');
      const stored = cloneStorageValue(value); // validation + detached copy (unchanged)
      const prev = storageEntryBytes.get(key);
      if (prev !== undefined) storageBytesTotal -= prev;
      storageMap.set(key, stored);
      const next = storageValueBytes(key, stored);
      storageEntryBytes.set(key, next);
      storageBytesTotal += next;
      // Self-heal byte accounting if the incremental total ever drifts
      // (e.g. a future mutating path bypasses the upkeep above): recompute
      // only when the running total goes negative, never on the hot path.
      if (storageBytesTotal < 0) recomputeStorageBytes();
    },
    removeStorageSync(key) {
      assertStorageKey(key, 'removeStorageSync');
      const prev = storageEntryBytes.get(key);
      if (prev !== undefined) storageBytesTotal -= prev;
      storageEntryBytes.delete(key);
      storageMap.delete(key);
    },
    clearStorageSync() { storageMap.clear(); storageEntryBytes.clear(); storageBytesTotal = 0; },
    getStorageInfoSync() {
      return storageInfoPayload();
    },
    // M803: getStorageInfo 异步面（callbackApi）与同步面同存同形。
    getStorageInfo: storageCallback('getStorageInfo', () => storageInfoPayload()),
    getStorage: storageCallback('getStorage', (o) => {
      if (typeof o.key !== 'string' || o.key.length === 0) {
        return failPayload('getStorage', 'key must be a non-empty string', 'WX_SHIM_INVALID_STORAGE_KEY');
      }
      const key = o.key;
      if (!storageMap.has(key)) return failPayload('getStorage', 'data not found', 'WX_SHIM_STORAGE_NOT_FOUND');
      return { data: cloneJsonValue(storageMap.get(key)) };
    }),
    setStorage: storageCallback('setStorage', (o) => {
      if (typeof o.key !== 'string' || o.key.length === 0) {
        return failPayload('setStorage', 'key must be a non-empty string', 'WX_SHIM_INVALID_STORAGE_KEY');
      }
      if (!isValidStorageValue(o.data)) {
        return failPayload('setStorage', 'value must be JSON-serializable', 'WX_SHIM_INVALID_STORAGE');
      }
      const key = o.key;
      const stored = cloneStorageValue(o.data); // validation + detached copy (unchanged)
      const prev = storageEntryBytes.get(key);
      if (prev !== undefined) storageBytesTotal -= prev;
      storageMap.set(key, stored);
      const next = storageValueBytes(key, stored);
      storageEntryBytes.set(key, next);
      storageBytesTotal += next;
      if (storageBytesTotal < 0) recomputeStorageBytes();
      return {};
    }),
    removeStorage: storageCallback('removeStorage', (o) => {
      if (typeof o.key !== 'string' || o.key.length === 0) {
        return failPayload('removeStorage', 'key must be a non-empty string', 'WX_SHIM_INVALID_STORAGE_KEY');
      }
      const key = o.key;
      const prev = storageEntryBytes.get(key);
      if (prev !== undefined) storageBytesTotal -= prev;
      storageEntryBytes.delete(key);
      storageMap.delete(key);
      return {};
    }),
    clearStorage: storageCallback('clearStorage', () => {
      storageMap.clear();
      storageEntryBytes.clear();
      storageBytesTotal = 0;
      return {};
    }),

    __audit_listApis() {
      return {
        implemented: [...WX_ENV_IMPLEMENTED_APIS],
        unsupported: [...WX_ENV_UNSUPPORTED_APIS],
        schemaVersion: WX_ENV_SCHEMA_VERSION,
        evidenceLayer: WX_ENV_EVIDENCE_LAYER,
      };
    },
    __audit_dispatchTouch(type, payload) {
      const map = { start: 'touchstart', move: 'touchmove', end: 'touchend', cancel: 'touchcancel' };
      const name = map[type] || type;
      if (!['touchstart', 'touchmove', 'touchend', 'touchcancel'].includes(name)) {
        throw new WxShimError(`__audit_dispatchTouch: unknown type "${String(type)}"`, 'WX_SHIM_INVALID_EVENT');
      }
      return listeners.dispatch(name, payload === undefined ? { touches: [], changedTouches: [] } : payload);
    },
    __audit_dispatchResize(payload) {
      const p = isPlainObject(payload) ? payload : {};
      if (p.windowWidth !== undefined || p.windowHeight !== undefined) {
        env._setSystemInfo({ windowWidth: p.windowWidth, windowHeight: p.windowHeight });
      }
      return listeners.dispatch('windowresize', p);
    },
    __audit_dispatchLifecycle(kind, payload) {
      if (kind !== 'show' && kind !== 'hide') throw new WxShimError(`__audit_dispatchLifecycle: kind must be show|hide, got "${String(kind)}"`, 'WX_SHIM_INVALID_EVENT');
      return listeners.dispatch(kind, payload === undefined ? {} : payload);
    },
    __audit_getState() {
      return {
        schemaVersion: WX_ENV_SCHEMA_VERSION,
        evidenceLayer: WX_ENV_EVIDENCE_LAYER,
        systemInfo: clonePlain(env._systemInfo),
        menuButton: { ...env._menuButton },
        loadedSubpackages: [...loadedSubpackages].sort(),
        predownloadedSubpackages: env._predownloaded ? [...env._predownloaded].sort() : [],
        declaredSubpackages: [...declaredSubpackages.entries()].map(([name, v]) => ({ name, root: v.root, independent: v.independent })),
        fonts: [...fontRegistry.entries()].map(([path, family]) => ({ path, family })),
        files: fs.listFiles(),
        packageFiles: [...fs._packageFiles].sort(),
        contextsCreated: ctxState.created,
        contextsByType: { ...ctxState.byType },
        listeners: listeners.names().map((n) => ({ event: n, count: listeners.count(n) })),
        storageKeys: [...storageMap.keys()].sort(),
        screenCanvasCreated: env._screenCanvasCreated === true,
      };
    },
  };

  // 显式拒绝面：挂成会抛 WxShimUnsupportedError 的函数（存在但 fail-closed）。
  for (const name of WX_ENV_UNSUPPORTED_APIS) {
    if (name in wx) continue;
    wx[name] = unsupported(name);
  }

  return { wx, env, fs };
}

export function installWxEnv(host, options = {}) {
  if (!host || (typeof host !== 'object' && typeof host !== 'function')) {
    throw new TypeError('installWxEnv: host must be an object (e.g. globalThis-style target)');
  }
  const hadOwn = Object.prototype.hasOwnProperty.call(host, 'wx');
  const prev = host.wx;
  const { wx, env, fs } = createWxEnv(options);
  host.wx = wx;
  let disposed = false;
  return {
    wx,
    env,
    fs,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (hadOwn) host.wx = prev;
      else delete host.wx;
    },
  };
}
