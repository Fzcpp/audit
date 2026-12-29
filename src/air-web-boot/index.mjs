/**
 * air-web-boot: original game page bootstrap on VirtualDocument + air-webhost.
 *
 * See `boot.mjs` for the boot sequence, the unified shared-WebGL2 scene pass pipeline
 * (scene-pass-graph.mjs), the layout feedback / shared-context contracts, and the
 * document image loader / SVG resource registry wiring (`images.mjs` helpers).
 */

export {
  AIR_WEB_BOOT_VERSION,
  AIR_WEB_BOOT_ERROR,
  AirWebBootError,
  airWebBootError,
  errorMessage,
  isAirWebBootError,
} from './errors.mjs';
export { createAirGameBoot, DEFAULT_MEDIA_GATE_TIMEOUT_MS } from './boot.mjs';
export { createBootClock, createFrameQueue, createBootPlatform, createFrameLoop } from './platform.mjs';
export {
  createDocumentImageElement,
  createDocumentImageLoader,
  createSvgImageDecoder,
  decodeDataUrl,
  documentImageResource,
  resolveDocumentImageUrl,
  seedBootResourceMap,
} from './images.mjs';
export { GL_SOURCE_UPLOAD_METHODS, glSourceArgIndex, installGlSourceUnwrap, resolveGlUploadSource } from './gl-sources.mjs';
export {
  CORE_WASM_REL,
  CORE_WASM_ROOT_PATH,
  createResourceLoader,
  createWasmLoader,
  decompressWasmBr,
  fetchWasmWithLoader,
  isWasmBrUrl,
  resolveCoreWasmUrl,
  resolveCoreWasmUrlCandidates,
  wasmBrUrl,
} from './resources.mjs';
export { resolveLayoutKernelUrl, resolveLayoutKernelUrlCandidates } from './boot.mjs';
export {
  buildScenePassGraph,
  bufferedInstanceCount,
  collectRootNodeIds,
  sliceDrawPlanView,
} from './scene-pass-graph.mjs';
export { default } from './boot.mjs';
