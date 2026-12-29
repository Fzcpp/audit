// audit 自有 wx 平台层入口（纯 JS，零 node: 导入，browser-safe/Node 双运行）。
// 导出 wx-env shim、最小 wx-entry 逻辑（含 runL3Probe 探针：AIR1 池校验 +
// wasm/loadFont/canvas2d 尽力触达，无包内资产时对应项 skipped）与 wx-wasm-loader
// （包路径守卫 + WXWebAssembly/WebAssembly 宿主适配 + 导出 ABI 校验）；不依赖
// typora 运行时。证据层级：L1-static-host-shim——未在微信开发者工具
// 模拟器（L3）或真机（L4）实跑，见 docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md §8.2。

export {
  WX_ENV_SCHEMA_VERSION,
  WX_ENV_EVIDENCE_LAYER,
  WX_ENV_IMPLEMENTED_APIS,
  WX_ENV_UNSUPPORTED_APIS,
  WxShimError,
  WxShimUnsupportedError,
  createWxEnv,
  installWxEnv,
} from './wx-env.mjs';

export {
  WX_ENTRY_SCHEMA_VERSION,
  WX_ENTRY_EVIDENCE_LAYER,
  PROBE_LOG_PREFIX,
  WASM_URL_RE,
  WX_ENTRY_AUDIT_CORE_WASM_PATHS,
  WX_ENTRY_DEFAULT_CORE_WASM_PATH,
  WxEntryError,
  createWxEntry,
  createBootToken,
  createBootTokenEntry,
  assertTokenLive,
  isTokenLive,
} from './wx-entry.mjs';

export {
  WX_WASM_LOADER_SCHEMA_VERSION,
  WX_WASM_LOADER_EVIDENCE_LAYER,
  WX_WASM_ERROR_CODES,
  WX_WASM_CORE_PROFILE,
  WX_WASM_CORE_ABI_VERSION,
  WX_WASM_CORE_CAPABILITY_MASK,
  WX_WASM_CORE_CAPABILITY_BITS,
  WX_WASM_CORE_REQUIRED_CAPABILITY_MASK,
  WX_WASM_CORE_PACKAGE_PATHS,
  WxWasmLoaderError,
  AUDIT_CORE_NAMESPACE_EXPORTS,
  AUDIT_CORE_LAYOUT_EXPORTS,
  AUDIT_CORE_FONT_EXPORTS,
  AUDIT_CORE_HIT_EXPORTS,
  AUDIT_CORE_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
  WASM_EXPORT_PROFILES,
  cleanPackageWasmPath,
  coreWasmBrPath,
  selectCoreNamespaceExports,
  validateWasmExports,
  verifyCoreWasmAbi,
  instantiateWxWasm,
  loadWxCoreWasm,
} from './wx-wasm-loader.mjs';
