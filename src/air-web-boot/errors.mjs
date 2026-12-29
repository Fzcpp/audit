/**
 * Structured errors for the air-web-boot game page bootstrap layer.
 *
 * Every failure path in `src/air-web-boot` uses a stable `code` so gates, browser
 * harnesses and tests can branch without parsing messages. The original error stays
 * reachable via `cause` (and `details.cause` where present).
 */

export const AIR_WEB_BOOT_VERSION = 'air-web-boot/1';

export const AIR_WEB_BOOT_ERROR = Object.freeze({
  INVALID_OPTIONS: 'AIR_WEB_BOOT_INVALID_OPTIONS',
  ENV_REQUIRED: 'AIR_WEB_BOOT_ENV_REQUIRED',
  HOST_INVALID: 'AIR_WEB_BOOT_HOST_INVALID',
  HOST_FAILED: 'AIR_WEB_BOOT_HOST_FAILED',
  VIEWPORT_INVALID: 'AIR_WEB_BOOT_VIEWPORT_INVALID',
  MODE_INVALID: 'AIR_WEB_BOOT_MODE_INVALID',
  HTML_MISSING: 'AIR_WEB_BOOT_HTML_MISSING',
  HTML_FETCH_FAILED: 'AIR_WEB_BOOT_HTML_FETCH_FAILED',
  CSS_LOAD_FAILED: 'AIR_WEB_BOOT_CSS_LOAD_FAILED',
  PRECOMPILED_RULES_REQUIRED: 'AIR_WEB_BOOT_PRECOMPILED_RULES_REQUIRED',
  PRECOMPILED_RULES_INVALID: 'AIR_WEB_BOOT_PRECOMPILED_RULES_INVALID',
  KEYFRAMES_REQUIRED: 'AIR_WEB_BOOT_KEYFRAMES_REQUIRED',
  KEYFRAMES_INVALID: 'AIR_WEB_BOOT_KEYFRAMES_INVALID',
  SCRIPT_LOAD_FAILED: 'AIR_WEB_BOOT_SCRIPT_LOAD_FAILED',
  SCRIPT_ERROR: 'AIR_WEB_BOOT_SCRIPT_ERROR',
  EVALUATOR_REQUIRED: 'AIR_WEB_BOOT_EVALUATOR_REQUIRED',
  WEBHOST_FAILED: 'AIR_WEB_BOOT_WEBHOST_FAILED',
  CANVAS_BACKEND_FAILED: 'AIR_WEB_BOOT_CANVAS_BACKEND_FAILED',
  INPUT_BRIDGE_FAILED: 'AIR_WEB_BOOT_INPUT_BRIDGE_FAILED',
  PRESENTER_FAILED: 'AIR_WEB_BOOT_PRESENTER_FAILED',
  AUDIO_FAILED: 'AIR_WEB_BOOT_AUDIO_FAILED',
  WEBGL2_UNAVAILABLE: 'AIR_WEB_BOOT_WEBGL2_UNAVAILABLE',
  SHAPER_REQUIRED: 'AIR_WEB_BOOT_SHAPER_REQUIRED',
  LAYOUT_WASM_FETCH_FAILED: 'AIR_WEB_BOOT_LAYOUT_WASM_FETCH_FAILED',
  CORE_WASM_FETCH_FAILED: 'AIR_WEB_BOOT_CORE_WASM_FETCH_FAILED',
  CORE_WASM_LOAD_FAILED: 'AIR_WEB_BOOT_CORE_WASM_LOAD_FAILED',
  CORE_WASM_INVALID: 'AIR_WEB_BOOT_CORE_WASM_INVALID',
  WASM_FETCH_FAILED: 'AIR_WEB_BOOT_WASM_FETCH_FAILED',
  WASM_BR_UNSUPPORTED: 'AIR_WEB_BOOT_WASM_BR_UNSUPPORTED',
  WASM_BR_DECOMPRESS_FAILED: 'AIR_WEB_BOOT_WASM_BR_DECOMPRESS_FAILED',
  WASM_TOO_LARGE: 'AIR_WEB_BOOT_WASM_TOO_LARGE',
  WASM_INVALID: 'AIR_WEB_BOOT_WASM_INVALID',
  ASSEMBLY_FAILED: 'AIR_WEB_BOOT_ASSEMBLY_FAILED',
  FRAME_FAILED: 'AIR_WEB_BOOT_FRAME_FAILED',
  NOT_INITIALIZED: 'AIR_WEB_BOOT_NOT_INITIALIZED',
  DISPOSED: 'AIR_WEB_BOOT_DISPOSED',
  BOOT_FAILED: 'AIR_WEB_BOOT_BOOT_FAILED',
});

export class AirWebBootError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'AirWebBootError';
    this.code = code;
    this.errorCode = code;
    if (details && typeof details === 'object') {
      this.details = { ...details };
      if (details.cause !== undefined) this.cause = details.cause;
    } else {
      this.details = {};
    }
  }
}

export function airWebBootError(code, message, details = undefined) {
  return new AirWebBootError(code, message, details);
}

export function errorMessage(err) {
  if (err && typeof err.message === 'string') return err.message;
  return String(err);
}

export function isAirWebBootError(err) {
  return !!err && err.name === 'AirWebBootError' && typeof err.code === 'string';
}
