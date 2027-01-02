/**
 * AirHostPlatform 平台接口契约（纯 JSDoc typedef + 方法清单 + 纯校验函数）。
 *
 * 运行时引擎核心只通过本接口接触宿主能力，严禁直接访问 document / HTMLElement / getComputedStyle /
 * elementFromPoint，严禁 Canvas2D 或 WebGL1 渲染回退。
 *
 * @typedef {Object} AirHostPlatform
 * @property {() => object} getScreenCanvas - 返回唯一屏幕 canvas 句柄（3D 与 UI 共用）。
 * @property {() => any} getWebGL2Context - 返回真实 WebGL2RenderingContext。
 *   若返回 null 或非 WebGL2 context，宿主入口必须立即 fail-fast（抛错终止启动），
 *   **严禁**回退到 `webgl` / `experimental-webgl` / `2d` 上下文。
 * @property {() => { width: number, height: number, dpr: number }} getViewport - 返回实时视口逻辑 CSS 尺寸与 DPR（窗口变化须反映新值）。
 * @property {() => number} now - 返回单调毫秒时间戳（ms）。
 * @property {(cb: (time: number) => void) => number|any} requestFrame - 请求下一帧回调（对齐 rAF 语义），返回帧 id。
 * @property {(id: number|any) => void} cancelFrame - 取消已请求的帧回调。
 * @property {(family: string, bytes: Uint8Array) => Promise<{ family: string }>} loadFont - 注册字体字节给平台字体引擎 / FontShaper，供度量与栅格化使用。
 * @property {(codePoint: number, font: { family: string, weight: number, style: string, sizePx: number }) => { width: number, height: number, bearingX: number, baselineY: number, source: object }} rasterizeGlyph - 返回字形位图（可上传 WebGL 纹理的 alpha/canvas 位图源 `source`）与度量。引擎核心只消费返回的 source 与数值度量，不调用 DOM canvas API。
 * @property {(src: string|Uint8Array) => Promise<{ image: object, width: number, height: number }>} decodeImage - 解码图片为可上传 WebGL 纹理的图像句柄与像素宽高。
 * @property {(url: string) => Promise<Uint8Array>} fetchBytes - 拉取二进制资源（AIR2 包 / 字体 / 图片等）。
 * @property {(cb: (ev: import('./vnode-contract.mjs').HostInputEvent) => void) => () => void} onInput - 订阅统一输入事件（坐标已换算为逻辑 CSS px），返回取消订阅函数。
 * @property {(cb: (viewport: { width: number, height: number, dpr: number }) => void) => () => void} onResize - 订阅视口变化，返回取消订阅函数。
 * @property {() => object} createDocumentShim - 创建虚拟文档 shim。
 *   作用域红线：**引擎核心绝不调用本方法**；只有 `host-browser` 入口调用它，把虚拟 document/window/Element
 *   等挂到游戏可见的全局作用域，使原游戏未改源码的 JS 跑在内存虚拟节点树上。
 */

export const PLATFORM_METHODS = Object.freeze([
  'getScreenCanvas',
  'getWebGL2Context',
  'getViewport',
  'now',
  'requestFrame',
  'cancelFrame',
  'loadFont',
  'rasterizeGlyph',
  'decodeImage',
  'fetchBytes',
  'onInput',
  'onResize',
  'createDocumentShim',
]);

/**
 * 纯函数：校验平台对象是否实现了全部必需方法。
 * 非异常校验契约（ADR-038 L2）：属性 getter / Proxy get 抛错记入 `missing` 并返回 `{ ok: false, missing }`，不伪造 `ok: true`；非对象输入报告全部方法缺失。
 * @param {object} p
 * @returns {{ ok: boolean, missing: string[] }}
 */
export function validatePlatform(p) {
  const usable = p !== null && (typeof p === 'object' || typeof p === 'function');
  const missing = [];
  for (const name of PLATFORM_METHODS) {
    let member;
    // catch-audit-allow: L2-explicit-validation explicit parameter validator reports unreadable methods via missing and ok:false
    try {
      member = usable ? p[name] : undefined;
    } catch (err) {
      member = undefined;
    }
    if (typeof member !== 'function') missing.push(name);
  }
  return { ok: missing.length === 0, missing };
}
