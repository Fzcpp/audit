/**
 * air-web-boot: original game page bootstrap on VirtualDocument + air-webhost.
 *
 * See `boot.mjs` for the boot sequence, the three pipeline modes (dom-ui / canvas2d /
 * webgl2-3d), frame ordering, the layout feedback / shared-context contracts, and the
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
export { createAirGameBoot, AIR_WEB_BOOT_MODES, DEFAULT_MEDIA_GATE_TIMEOUT_MS } from './boot.mjs';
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
export { collectRootNodeIds, planPresentSplit, rootBackgroundPrefixCount, sliceDrawPlanView } from './present-split.mjs';
export { default } from './boot.mjs';
