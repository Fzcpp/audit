/**
 * air-input：输入桥 + 命中测试 + 焦点工具公共出口。
 * 导入零副作用；不注册全局监听、不访问宿主全局能力。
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
export * from './hit-test.mjs';
export * from './focus.mjs';
