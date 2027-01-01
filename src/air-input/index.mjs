/**
 * air-input：输入桥 + 生产命中测试适配器/打包器 + 焦点工具公共出口。
 * 导入零副作用；不注册全局监听、不访问宿主全局能力。
 * 旧 JS 命中测试 oracle 模块已退役；生产命中测试走 Rust `air_hit_*`（hit-core-adapter.mjs）。
 */
export {
  createAirInputBridge,
  DEFAULT_CLICK_THRESHOLD_PX,
  DEFAULT_CLICK_INTERVAL_MS,
  COMPAT_MOUSE_POINTER_TYPES,
  POINTER_EVENT_TYPES,
  MOUSE_EVENT_TYPES,
  TOUCH_EVENT_TYPES,
  TOUCH_TO_POINTER_MAP,
  BRIDGE_INPUT_TYPES,
  KEY_EVENT_TYPES,
} from './bridge.mjs';
export {
  parseTouchAction,
  parseOverscrollBehavior,
} from './geometry.mjs';
export * from './geometry.mjs';
export * from './transform.mjs';
export * from './hit1-pack.mjs';
export * from './hit-core-adapter.mjs';
export * from './focus.mjs';
