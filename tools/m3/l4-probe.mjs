// M296 M3 L4 游戏内日志探针（纯 JS，browser-safe / Node 双运行，零 node: 导入）。
//
// 职责：在微信小游戏游戏 realm 内以结构化日志 `[audit-wx-l4] ...` 输出一组
// 一次性环境事实，供真机亲验（L4）时与设备对照表交叉核对。每行带
// `probe=<section>` 与 `status=` 字段，值域 status ∈ {ok, unavailable, error}：
// - `ok`：该节能力实际调用成功并取到值（只证明「本次调用取到值」，
//   不证明像素/渲染正确性——像素结论须用户亲眼确认，见 docs/07 §8.2 L4）
// - `unavailable`：宿主缺对应能力（fail-closed，不冒称、不抛错中断游戏）
// - `error`：调用抛错并记录 message（同样 fail-closed，探针整体绝不抛错）
//
// 本模块不做任何渲染结论、不写文件、不改全局；wx-entry 可在启动后调用
// `runL4Probe(wx, { log })` 把结构化日志转发到 console。证据层级：
// 探针在 Node/wx-env shim 下的输出只证明契约自洽（L1-static-host-shim）；
// 真机结论只认真机游戏内日志输出（docs/07 §8.2 L4 行）。

export const L4_PROBE_SCHEMA_VERSION = 'audit-wx-l4-probe/1';
export const L4_PROBE_LOG_PREFIX = '[audit-wx-l4]';
export const L4_PROBE_EVIDENCE_LAYER = 'L1-static-host-shim-probe-contract';

/** 探针固定的节清单（与验收表 EV-* 项一对一映射见 check-l4.mjs）。 */
export const L4_PROBE_SECTIONS = Object.freeze([
  'system',
  'capsule',
  'text',
  'gl',
  'texture',
  'jsvm',
  'image',
]);

/** 纯函数：把任意值收敛为可稳定 JSON 序列化的摘要（避免循环引用/不可序列化值
 *  进入日志行；数值保留、字符串截断、对象只留摘要键）。 */
export function summarizeForLog(value, depth = 0) {
  if (value === null || value === undefined) return null;
  const t = typeof value;
  if (t === 'number') return Number.isFinite(value) ? value : String(value);
  if (t === 'string') return value.length > 120 ? `${value.slice(0, 120)}...` : value;
  if (t === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 16).map((v) => summarizeForLog(v, depth + 1));
  if (t === 'object') {
    if (depth > 2) return '[depth-limit-object]';
    const out = {};
    for (const k of Object.keys(value).slice(0, 32)) {
      out[k] = summarizeForLog(value[k], depth + 1);
    }
    return out;
  }
  return String(value);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// ---------------------------------------------------------------------------
// 各节探针（每节返回 { section, status, data }；内部异常一律在调用方收敛）
// ---------------------------------------------------------------------------

function probeSystem(wx) {
  if (typeof wx.getSystemInfoSync !== 'function') {
    return { section: 'system', status: 'unavailable', data: { reason: 'wx.getSystemInfoSync is not a function' } };
  }
  const info = wx.getSystemInfoSync();
  if (!isPlainObject(info)) {
    return { section: 'system', status: 'error', data: { reason: 'getSystemInfoSync did not return an object' } };
  }
  // 只摘录矩阵对照需要的字段：设备/系统/平台/基础库/微信版本/窗口/DPR/安全区。
  const data = {
    brand: summarizeForLog(info.brand),
    model: summarizeForLog(info.model),
    system: summarizeForLog(info.system),
    platform: summarizeForLog(info.platform),
    benchmarkLevel: numOrNull(info.benchmarkLevel),
    version: summarizeForLog(info.version),
    SDKVersion: summarizeForLog(info.SDKVersion),
    pixelRatio: numOrNull(info.pixelRatio),
    windowWidth: numOrNull(info.windowWidth),
    windowHeight: numOrNull(info.windowHeight),
    screenWidth: numOrNull(info.screenWidth),
    screenHeight: numOrNull(info.screenHeight),
    statusBarHeight: numOrNull(info.statusBarHeight),
    safeArea: isPlainObject(info.safeArea) ? summarizeForLog(info.safeArea) : null,
  };
  return { section: 'system', status: 'ok', data };
}

function probeCapsule(wx) {
  if (typeof wx.getMenuButtonBoundingClientRect !== 'function') {
    return { section: 'capsule', status: 'unavailable', data: { reason: 'wx.getMenuButtonBoundingClientRect is not a function' } };
  }
  const rect = wx.getMenuButtonBoundingClientRect();
  if (!isPlainObject(rect)) {
    return { section: 'capsule', status: 'error', data: { reason: 'getMenuButtonBoundingClientRect did not return an object' } };
  }
  const data = {
    left: numOrNull(rect.left),
    top: numOrNull(rect.top),
    width: numOrNull(rect.width),
    height: numOrNull(rect.height),
    right: numOrNull(rect.right),
    bottom: numOrNull(rect.bottom),
  };
  return { section: 'capsule', status: 'ok', data };
}

function probeText(wx, opts) {
  // 需要能创建 2d canvas 才能 measureText；缺 createCanvas 或缺 getTextLineHeight
  // 都如实标 unavailable（docs/07 §7.4：真机 TextMetrics 可能无 fontBoundingBox*）。
  if (typeof wx.createCanvas !== 'function') {
    return { section: 'text', status: 'unavailable', data: { reason: 'wx.createCanvas is not a function' } };
  }
  const canvas = wx.createCanvas();
  const ctx = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
  if (!ctx || typeof ctx.measureText !== 'function') {
    return { section: 'text', status: 'unavailable', data: { reason: 'canvas 2d context or measureText unavailable' } };
  }
  const fontSize = typeof opts.fontSize === 'number' && Number.isFinite(opts.fontSize) && opts.fontSize > 0 ? opts.fontSize : 40;
  const font = typeof opts.font === 'string' && opts.font ? opts.font : `${fontSize}px sans-serif`;
  try { ctx.font = font; } catch { /* 只读 font 的宿主也允许继续 measure */ }
  // shim 形态的 2d 上下文用 fontSize 数值属性度量（wx-env 约定）；真机忽略此赋值。
  try { ctx.fontSize = fontSize; } catch { /* ignore */ }
  const samples = Array.isArray(opts.samples) && opts.samples.length > 0
    ? opts.samples.map((s) => String(s)).slice(0, 8)
    : ['Ag', '123', '国'];
  const metrics = samples.map((text) => {
    const m = ctx.measureText(text);
    if (!m || typeof m !== 'object') return { text, ok: false };
    return {
      text,
      ok: true,
      width: numOrNull(m.width),
      actualBoundingBoxAscent: numOrNull(m.actualBoundingBoxAscent),
      actualBoundingBoxDescent: numOrNull(m.actualBoundingBoxDescent),
      fontBoundingBoxAscent: numOrNull(m.fontBoundingBoxAscent),
      fontBoundingBoxDescent: numOrNull(m.fontBoundingBoxDescent),
    };
  });
  let lineHeight = null;
  let lineHeightError = null;
  if (typeof wx.getTextLineHeight === 'function') {
    try {
      const v = wx.getTextLineHeight({ fontFamily: 'sans-serif', text: samples[0], fontSize });
      lineHeight = numOrNull(v);
    } catch (e) {
      lineHeightError = e && e.message ? String(e.message) : String(e);
    }
  }
  return {
    section: 'text',
    status: 'ok',
    data: { font, fontSize, samples: metrics, lineHeight, lineHeightError },
  };
}

function probeGl(wx) {
  if (typeof wx.createCanvas !== 'function' && typeof wx.createOffscreenCanvas !== 'function') {
    return { section: 'gl', status: 'unavailable', data: { reason: 'no canvas factory on wx' } };
  }
  const makeCanvas = () => (typeof wx.createOffscreenCanvas === 'function'
    ? wx.createOffscreenCanvas({ width: 8, height: 8 })
    : wx.createCanvas());
  // 先 webgl2 后 webgl（同 canvas 只能取一种上下文；各用独立 canvas 互不干扰）。
  // 状态语义（与文件头契约一致）：getContext 抛错记 threw=true；无任一路成功时，
  // 只要有抛错即 status='error'；仅返回 null/无 canvas 才记 'unavailable'。
  const tryVersion = (type) => {
    try {
      const canvas = makeCanvas();
      if (!canvas || typeof canvas.getContext !== 'function') return { type, ok: false, threw: false, reason: 'no canvas' };
      const gl = canvas.getContext(type);
      if (!gl) return { type, ok: false, threw: false, reason: 'getContext returned null' };
      const versionConst = typeof gl.VERSION === 'number' ? gl.VERSION : 0x1f02;
      const version = typeof gl.getParameter === 'function' ? gl.getParameter(versionConst) : null;
      return {
        type,
        ok: typeof version === 'string' && version.length > 0,
        threw: false,
        version: typeof version === 'string' ? version : null,
        constructorName: (gl.constructor && typeof gl.constructor.name === 'string') ? gl.constructor.name : null,
      };
    } catch (e) {
      return { type, ok: false, threw: true, reason: e && e.message ? String(e.message) : String(e) };
    }
  };
  const webgl2 = tryVersion('webgl2');
  const webgl1 = tryVersion('webgl');
  const anyOk = webgl2.ok || webgl1.ok;
  const anyThrew = webgl2.threw === true || webgl1.threw === true;
  return {
    section: 'gl',
    status: anyOk ? 'ok' : (anyThrew ? 'error' : 'unavailable'),
    data: { webgl2, webgl1 },
  };
}

function probeTexture(wx) {
  // 纹理条带探针（docs/07 §8.3 第 5 项，真机 texSubImage2D 局部更新取证）：
  // CPU 拼 64x64 条带 → texImage2D 上传 → texSubImage2D 局部更新 → 绑定 FBO
  // 回读左上角与偏移处像素。WebGL 规范下 readPixels 只读当前绑定
  // framebuffer，故必须把纹理绑到 FBO 颜色附件后回读；直接对无附件的默认
  // backbuffer 回读会恒读全零（默认帧缓冲为空）。ok 条件：FBO 路径回读标志像素
  // 同时正确；若宿主缺 FBO/readPixels 能力，则退为 ok=texImage2D/texSubImage2D
  // 调用成功且 gl.getError()===0，并用 readbackMode/reason 显式披露降级。
  // 状态语义：缺能力 → unavailable；调用抛错/回读不一致 → error。
  if (typeof wx.createOffscreenCanvas !== 'function' && typeof wx.createCanvas !== 'function') {
    return { section: 'texture', status: 'unavailable', data: { reason: 'no canvas factory on wx' } };
  }
  const makeCanvas = () => (typeof wx.createOffscreenCanvas === 'function'
    ? wx.createOffscreenCanvas({ type: 'webgl', width: 64, height: 64 })
    : wx.createCanvas());
  const canvas = makeCanvas();
  const gl = (canvas && typeof canvas.getContext === 'function' ? canvas.getContext('webgl2') : null)
    || (canvas && typeof canvas.getContext === 'function' ? canvas.getContext('webgl') : null);
  if (!gl || typeof gl.createTexture !== 'function') {
    return { section: 'texture', status: 'unavailable', data: { reason: 'webgl context unavailable' } };
  }
  if (typeof gl.texSubImage2D !== 'function' || typeof gl.readPixels !== 'function') {
    return { section: 'texture', status: 'unavailable', data: { reason: 'gl.texSubImage2D or gl.readPixels unavailable' } };
  }
  const W = 64;
  const H = 64;
  const strip = new Uint8Array(W * H * 4);
  // 左上角标志像素 (255,0,0,255)；偏移 (32,0) 处第二标志 (0,255,0,255)。
  const setPx = (x, y, r, g, b, a) => {
    const i = (y * W + x) * 4;
    strip[i] = r; strip[i + 1] = g; strip[i + 2] = b; strip[i + 3] = a;
  };
  setPx(0, 0, 255, 0, 0, 255);
  setPx(32, 0, 0, 255, 0, 255);
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, strip);
  const patch = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < patch.length; i += 4) { patch[i] = 0; patch[i + 1] = 0; patch[i + 2] = 255; patch[i + 3] = 255; }
  // 局部更新：偏移目标处写入 4x4 蓝色块，源起点必须 0
  // （真机忽略 UNPACK_SKIP_*，源起点非 0 会取错像素；docs/07 §7.3）。
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 32, 0, 4, 4, gl.RGBA, gl.UNSIGNED_BYTE, patch);

  let readback = null;
  let readbackError = null;
  let readbackMode = null;
  let fboComplete = null;
  const haveFbo = typeof gl.createFramebuffer === 'function'
    && typeof gl.bindFramebuffer === 'function'
    && typeof gl.framebufferTexture2D === 'function'
    && typeof gl.checkFramebufferStatus === 'function';
  try {
    if (haveFbo) {
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      const st = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      fboComplete = st === gl.FRAMEBUFFER_COMPLETE;
      const px = new Uint8Array(4);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      const topLeft = [px[0], px[1], px[2], px[3]];
      const px2 = new Uint8Array(4);
      gl.readPixels(32, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px2);
      const offset = [px2[0], px2[1], px2[2], px2[3]];
      readback = { topLeft, offset, topLeftIsRed: topLeft[0] === 255 && topLeft[3] === 255, offsetIsBlue: offset[2] === 255 && offset[3] === 255 };
      readbackMode = 'fbo';
      try { gl.bindFramebuffer(gl.FRAMEBUFFER, null); } catch { /* ignore */ }
      try { gl.deleteFramebuffer(fb); } catch { /* ignore */ }
    }
  } catch (e) {
    readbackError = e && e.message ? String(e.message) : String(e);
  }
  if (readbackMode !== 'fbo') {
    // 降级仅限「宿主缺 FBO API 且未抛错」：调用已成功发出，以 getError 复核
    // 后记 ok 并披露 reason（回读不可达时 status 仅证明调用形态+无 GL 错误）。
    // FBO API 齐全但 createFramebuffer/readPixels 抛错（即使 getError===0）
    // 属真实失败，一律记 error 并保留 readbackError，不得冒称降级 ok。
    const glError = typeof gl.getError === 'function' ? gl.getError() : null;
    const degradedEligible = !haveFbo && readbackError === null;
    const degradedOk = degradedEligible && glError === 0;
    try { gl.deleteTexture(tex); } catch { /* ignore */ }
    return {
      section: 'texture',
      status: degradedOk ? 'ok' : 'error',
      data: {
        stripBytes: strip.byteLength, patchBytes: patch.byteLength,
        readbackMode: degradedEligible ? 'no-fbo-degraded' : 'fbo-failed',
        readback: null, readbackError, fboComplete, glError,
        reason: degradedOk
          ? 'fbo apis unavailable on host'
          : (degradedEligible
            ? 'fbo readback unavailable and gl.getError() !== 0'
            : 'fbo readback attempt threw'),
      },
    };
  }
  try { gl.deleteTexture(tex); } catch { /* ignore */ }
  const ok = readback.topLeftIsRed && readback.offsetIsBlue && fboComplete === true;
  return {
    section: 'texture',
    status: ok ? 'ok' : 'error',
    data: { stripBytes: strip.byteLength, patchBytes: patch.byteLength, readback, readbackError, readbackMode: 'fbo', fboComplete },
  };
}

function probeJsvm(host) {
  // 特性检测只读不写：typeof 守卫枚举宿主全局存在性（不调用 eval/Function，
  // 试探只用 typeof —— 调用本身可能在真机抛错或污染）。Promise 时序本节
  // 不做等待检测（探针同步契约），只记录 Promise 是否为 function。
  const g = host || {};
  const has = (name) => {
    try { return typeof g[name] !== 'undefined'; } catch { return false; }
  };
  const isFn = (name) => {
    try { return typeof g[name] === 'function'; } catch { return false; }
  };
  const data = {
    TextEncoder: has('TextEncoder'),
    TextDecoder: has('TextDecoder'),
    Path2D: has('Path2D'),
    WXWebAssembly: has('WXWebAssembly') || has('WebAssembly'),
    Promise: isFn('Promise'),
    Proxy: has('Proxy'),
    evalType: (() => { try { return typeof g.eval; } catch { return 'error'; } })(),
    FunctionType: (() => { try { return typeof g.Function; } catch { return 'error'; } })(),
  };
  return { section: 'jsvm', status: 'ok', data };
}

function probeImage(wx) {
  if (typeof wx.createImage !== 'function') {
    return { section: 'image', status: 'unavailable', data: { reason: 'wx.createImage is not a function' } };
  }
  const img = wx.createImage();
  if (!img || typeof img !== 'object') {
    return { section: 'image', status: 'unavailable', data: { reason: 'createImage returned no object' } };
  }
  const data = {
    hasSrcSetter: (() => {
      try { img.src = ''; return true; } catch { return false; }
    })(),
    initialComplete: img.complete === true,
  };
  return { section: 'image', status: 'ok', data };
}

// ---------------------------------------------------------------------------
// 汇总运行
// ---------------------------------------------------------------------------

const SECTION_FNS = {
  system: (wx) => probeSystem(wx),
  capsule: (wx) => probeCapsule(wx),
  text: (wx, opts) => probeText(wx, opts),
  gl: (wx) => probeGl(wx),
  texture: (wx) => probeTexture(wx),
  jsvm: (wx, opts) => probeJsvm(opts.host || wxHostOf(wx)),
  image: (wx) => probeImage(wx),
};

function wxHostOf(wx) {
  // JSVM 全局探测优先看注入 host，其次看全局作用域自身的存在性记账：
  // 本模块只读 globalThis 的 typeof 结果，不写任何全局。
  return typeof globalThis !== 'undefined' ? globalThis : null;
}

/** 运行全部 L4 探针节（同步、绝不抛错）。
 *  @param wx 宿主 wx 对象（真机为微信全局 wx；Node 单测为 wx-env shim）。
 *  @param options.log 可选日志回调（缺省 console.log）；每节一行结构化日志。
 *  @param options.host JSVM 探测的宿主全局对象（缺省 globalThis）。
 *  @param options.sections 只跑子集（缺省全跑；未知节名忽略并记 unavailable 行）。
 *  @param options.font/fontSize/samples text 节参数透传。
 *  返回 { schemaVersion, evidenceLayer, sections: {<name>:{status,data}}, lines }。 */
export function runL4Probe(wx, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const logFn = typeof opts.log === 'function'
    ? opts.log
    : (typeof console !== 'undefined' && console && typeof console.log === 'function' ? console.log.bind(console) : null);
  const lines = [];
  const emit = (msg) => {
    const line = `${L4_PROBE_LOG_PREFIX} ${msg}`;
    lines.push(line);
    if (logFn) {
      try { logFn(line); } catch { /* 探针日志失败绝不中断游戏 */ }
    }
  };
  const wanted = Array.isArray(opts.sections) && opts.sections.length > 0
    ? opts.sections
    : [...L4_PROBE_SECTIONS];
  const sections = {};
  const hostWx = wx && typeof wx === 'object' ? wx : null;
  if (!hostWx) {
    emit('probe=system status=unavailable reason=no-wx-host');
    for (const name of wanted) {
      sections[name] = { section: name, status: 'unavailable', data: { reason: 'no wx host provided' } };
      if (name !== 'system') emit(`probe=${name} status=unavailable reason=no-wx-host`);
    }
    return { schemaVersion: L4_PROBE_SCHEMA_VERSION, evidenceLayer: L4_PROBE_EVIDENCE_LAYER, sections, lines };
  }
  for (const name of wanted) {
    const fn = SECTION_FNS[name];
    if (!fn) {
      sections[name] = { section: name, status: 'unavailable', data: { reason: `unknown section ${name}` } };
      emit(`probe=${name} status=unavailable reason=unknown-section`);
      continue;
    }
    try {
      const res = fn(hostWx, opts);
      sections[name] = res;
      emit(`probe=${name} status=${res.status} data=${JSON.stringify(summarizeForLog(res.data))}`);
    } catch (e) {
      const message = e && e.message ? String(e.message) : String(e);
      sections[name] = { section: name, status: 'error', data: { message } };
      emit(`probe=${name} status=error message=${JSON.stringify(message)}`);
    }
  }
  return { schemaVersion: L4_PROBE_SCHEMA_VERSION, evidenceLayer: L4_PROBE_EVIDENCE_LAYER, sections, lines };
}
