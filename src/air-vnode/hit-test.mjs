/**
 * air-vnode 命中测试（M924 / M194）：委托到唯一规范实现 `src/air-input/hit-test.mjs`。
 *
 * M233 起生产 `VirtualDocument.elementFromPoint/elementsFromPoint` 走统一核心
 * `air_hit_*` 适配器（`hit-core-adapter.mjs`）；`document.mjs` 不导入本文件
 *（视口尺寸读取使用 `./helpers.mjs` 的 `readViewportSize`）。本文件仅保留为
 * 测试用 oracle re-export，不在生产模块图内。
 *
 * 几何经节点自身的 `_layoutRect()` / `_layoutRects()` 与文档级
 * `_layoutProvider` 读取（与 nodes.mjs 的 getBoundingClientRect 同一坐标
 * 空间：视口 CSS px，即 clientX/clientY 空间），样式经节点 `styleRecord`
 * （优先）或行内 `style` 读取；宿主在 boot 时挂上的布局提供者同样生效。
 * 文档面语义（display:none / [hidden] / input[type=hidden] / display:contents、
 * pointer-events 与 visibility 三态继承、clipRect 与 overflow 裁剪、transform
 * 逆矩阵、多矩形、z-index 层叠、文本命中归并父元素、环/深度/访问预算与
 * childNodes 快照）全部由 air-input/hit-test.mjs 的同一遍历提供，本文件
 * 不再维护第二份拷贝。
 */
export {
  collectHitElementsAtPoint,
  parseHitTestTransformMatrix,
  readViewportSize,
} from '../air-input/hit-test.mjs';
