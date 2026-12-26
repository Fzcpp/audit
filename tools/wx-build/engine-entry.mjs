// audit wx 主包共享引擎默认入口（tools/wx-build/engine-bundle.mjs 的默认
// `--engine-bundle` 入口）：纯模块导出、无顶层副作用，供主包 shared/audit-engine.js
// 静态打包。T1/T3 的 wx 专用 wasm loader / EngineHost 落地后由后续任务在
// build-wx 调用处指定 `--engine-entry` 指向正式 wx 入口（或更新本清单）。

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
