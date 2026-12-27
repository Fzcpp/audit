/**
 * air-web-boot: original game page bootstrap on VirtualDocument + air-webhost.
 *
 * See `boot.mjs` for the boot sequence, the three pipeline modes (dom-ui / canvas2d /
 * webgl2-3d), frame ordering, and the layout feedback / shared-context contracts.
 */

export {
  AIR_WEB_BOOT_VERSION,
  AIR_WEB_BOOT_ERROR,
  AirWebBootError,
  airWebBootError,
  errorMessage,
  isAirWebBootError,
} from './errors.mjs';
export { createAirGameBoot, AIR_WEB_BOOT_MODES } from './boot.mjs';
export { GL_SOURCE_UPLOAD_METHODS, glSourceArgIndex, installGlSourceUnwrap, resolveGlUploadSource } from './gl-sources.mjs';
export { collectRootNodeIds, planPresentSplit, rootBackgroundPrefixCount, sliceDrawPlanView } from './present-split.mjs';
export { default } from './boot.mjs';
