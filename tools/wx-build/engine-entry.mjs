// audit wx 主包共享引擎默认入口（tools/wx-build/engine-bundle.mjs 的默认
// `--engine-bundle` 入口）：纯模块导出、无顶层副作用，供主包 shared/audit-engine.js
// 静态打包。M437：导出 wx boot 预热入口 bootWxAuditEngine /
// createWxAuditEngineBoot（复用 M424 wx-wasm-loader 与 M430 wx-engine-boot），
// 主包 launcher 在加载分包前经 CommonJS require 调用它完成双 wasm 实例化 +
// 零模板内核预热。M444：re-export M431 wx-engine-mount-timing 的
// withMountTiming / wrapMount 与常量/schema 版本，供 build-wx 生成的子包
// game.js 工厂通过共享引擎 bundle 调用带计时的 mount 入口。M450：同时透传
// M442 wx-mount-renderer（mountRenderer 命名空间 + createWxMountRenderer 等
// 导出）与 RENDERER_STATUS / FRAME_MS_STATUS（含 measured），供子包把真实
// renderer 传给 withMountTiming 测得 frameMs。M454：re-export M454 wx-mount-pipeline
// （mountPipeline 命名空间 + createWxMountPipeline / WX_MOUNT_PIPELINE_* 常量与错误类），
// 把「内核布局 → drawPlan → 渲染器上传/首帧 → withMountTiming 计时」串进共享引擎 bundle。
// 所有导出来自纯 JS 模块（零 node: 导入），可被 M425 bundler 降级为 ES2018/CommonJS。

import { createWxEngineBoot } from '../../src/platform/wx/wx-engine-boot.mjs';

export const WX_ENGINE_ENTRY_SCHEMA_VERSION = 'audit-wx-engine-entry/1';

export * as wxWasmLoader from '../../src/platform/wx/wx-wasm-loader.mjs';
export * as wxEngineBoot from '../../src/platform/wx/wx-engine-boot.mjs';
export * as mountTiming from '../../src/platform/wx/wx-engine-mount-timing.mjs';
export * as mountRenderer from '../../src/platform/wx/wx-mount-renderer.mjs';
export * as mountPipeline from '../../src/platform/wx/wx-mount-pipeline.mjs';
export * as kernel from '../../kernel/session.mjs';
export * as fontShaper from '../../src/font-shaper-rs/index.mjs';
export * as fontShaperBridge from '../../src/font-shaper-rs/l1-bridge.mjs';
export * as ir from '../../src/ir/container.mjs';
export * as loader from '../../src/ir-loader/load-template.mjs';
export * as validator from '../../src/package-validator/validate-bundle.mjs';
export * as runtimeBridge from '../../src/runtime/air1-runtime-bridge.mjs';
export * as textL1 from '../../src/text-l1/pen-run.mjs';

export {
  AUDIT_ABI,
  AUDIT_STATUS_OK,
  AUDIT_STATUS_RESYNC,
  AUDIT_STATUS_PROTOCOL_ERROR,
  AuditKernelSession,
  AuditKernelSessionError,
  createAuditKernelSession,
  createAuditKernelSessionSync,
  instantiateAuditWasm,
  validateAuditWasmExports,
} from '../../kernel/session.mjs';

export {
  FontShaper,
  FontShaperError,
  UnsupportedShapingError,
  createShapedAdvanceCache,
  loadFontShaper,
} from '../../src/font-shaper-rs/index.mjs';

export {
  FontShaperBridgeError,
  buildTextBundleFromShaper,
  createFontMetricsResolver,
  createFontShaperAdvanceProvider,
  createFontShaperGlyphProvider,
  measureRun,
} from '../../src/font-shaper-rs/l1-bridge.mjs';

export {
  IrContainer,
  buildContainer,
  buildStringsSection,
  decodeStringPool,
  openContainer,
  readStringPoolFromContainer,
} from '../../src/ir/container.mjs';

export {
  createValidatedContext,
  isValidPackage,
  materializeStateOps,
  openTemplateDescriptors,
  openTemplatePackage,
  validatePackage,
} from '../../src/ir-loader/load-template.mjs';

export {
  PackageValidationError,
  sha256Hex,
  validateAir1Bytes,
  validatePackageBundle,
} from '../../src/package-validator/validate-bundle.mjs';

export {
  AIR1_BRIDGE_VERSION,
  adaptAir1TemplateForRuntime,
  buildRuntimeTemplatesFromAir1,
  materializeRuntimeStateOps,
} from '../../src/runtime/air1-runtime-bridge.mjs';

export {
  computePenDelta,
  computePenRun,
  diffGlyphPositions,
  diffPenPositions,
  planPenRun,
  penRun,
} from '../../src/text-l1/pen-run.mjs';

export {
  WX_WASM_LOADER_SCHEMA_VERSION,
  WX_WASM_LOADER_EVIDENCE_LAYER,
  WX_WASM_ERROR_CODES,
  WxWasmLoaderError,
  AUDIT_LAYOUT_KERNEL_EXPORTS,
  AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS,
  AUDIT_FONT_SHAPER_EXPORTS,
  AUDIT_FONT_SHAPER_REQUIRED_EXPORTS,
  WASM_EXPORT_PROFILES,
  cleanPackageWasmPath,
  validateWasmExports,
  instantiateWxWasm,
} from '../../src/platform/wx/wx-wasm-loader.mjs';

export {
  WX_ENGINE_BOOT_SCHEMA_VERSION,
  WX_ENGINE_BOOT_EVIDENCE_LAYER,
  BOOT_PREWARM_LOG_PREFIX,
  BOOT_PREWARM_TREE_KEY,
  BOOT_PREWARM_VIEWPORT,
  BOOT_PREWARM_WASM_PATHS,
  BOOT_PREWARM_EXPECTED_EXPORTS,
  BOOT_PREWARM_STAGES,
  BOOT_PREWARM_BOUNDARY,
  WX_ENGINE_BOOT_ERROR_CODES,
  WxEngineBootError,
  createWxEngineBoot,
  bootAuditEngine,
} from '../../src/platform/wx/wx-engine-boot.mjs';

export {
  WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION,
  WX_ENGINE_MOUNT_TIMING_EVIDENCE_LAYER,
  MOUNT_TIMING_LOG_PREFIX,
  FRAME_MS_STATUS,
  RENDERER_STATUS,
  WASM_COMPILE_TRACE_STATUS,
  MOUNT_TIMING_STAGES,
  MOUNT_TIMING_MS_FIELDS,
  MOUNT_TIMING_COUNT_FIELDS,
  MOUNT_TIMING_OPTIONAL_FIELDS,
  WX_MOUNT_TIMING_ERROR_CODES,
  WxEngineMountTimingError,
  withMountTiming,
  wrapMount,
} from '../../src/platform/wx/wx-engine-mount-timing.mjs';

export {
  WX_MOUNT_RENDERER_SCHEMA_VERSION,
  WX_MOUNT_RENDERER_EVIDENCE_LAYER,
  WX_MOUNT_RENDERER_BACKEND,
  WX_MOUNT_RENDERER_ERROR_CODES,
  WxMountRendererError,
  createWxMountRenderer,
  inspectWxDrawPlan,
  freshWxFrameRecord,
} from '../../src/platform/wx/wx-mount-renderer.mjs';

export {
  WX_MOUNT_PIPELINE_SCHEMA_VERSION,
  WX_MOUNT_PIPELINE_EVIDENCE_LAYER,
  WX_MOUNT_PIPELINE_LOG_PREFIX,
  WX_MOUNT_PIPELINE_DEFAULT_CAPACITY,
  WX_MOUNT_PIPELINE_DEFAULT_VIEWPORT,
  WX_MOUNT_PIPELINE_ERROR_CODES,
  WxMountPipelineError,
  createWxMountPipeline,
} from '../../src/platform/wx/wx-mount-pipeline.mjs';

function isPlainOptions(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function adaptWxEngineOptions(options, label) {
  if (!isPlainOptions(options)) {
    throw new TypeError(`${label}: options must be a plain object`);
  }
  const adapted = { ...options };
  if (adapted.host === undefined) {
    if (typeof WXWebAssembly !== 'undefined' && WXWebAssembly && typeof WXWebAssembly.instantiate === 'function') {
      adapted.host = WXWebAssembly;
    } else if (typeof WebAssembly !== 'undefined' && WebAssembly && typeof WebAssembly.instantiate === 'function') {
      adapted.host = WebAssembly;
    }
  }
  return adapted;
}

// wx 全局适配的 boot 控制器构造器：未显式传 options.host 时按 wx 运行时顺序
// 选择 WXWebAssembly → WebAssembly；CommonJS bundle（shared/audit-engine.js）
// 加载后由 launcher 以 require(...).createWxAuditEngineBoot(options).boot()
// 或 require(...).bootWxAuditEngine(options) 调用，其余注入面原样透传
// M430 createWxEngineBoot（clock / log / createKernelSession / loadFontShaper 等）。
export function createWxAuditEngineBoot(options = {}) {
  return createWxEngineBoot(adaptWxEngineOptions(options, 'createWxAuditEngineBoot'));
}

export async function bootWxAuditEngine(options = {}) {
  return createWxAuditEngineBoot(options).boot();
}
