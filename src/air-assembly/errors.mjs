/**
 * Structured errors for the AIR1 runtime assembly layer.
 *
 * Every failure path in `src/air-assembly` uses a stable `code` so callers (gates, tests,
 * bootstrap wrappers) can branch without parsing messages. Original errors stay reachable via
 * `cause`.
 */

export const AIR_ASSEMBLY_ERROR = Object.freeze({
  INVALID_OPTIONS: 'AIR_ASSEMBLY_INVALID_OPTIONS',
  PLATFORM_REQUIRED: 'AIR_ASSEMBLY_PLATFORM_REQUIRED',
  PLATFORM_INVALID: 'AIR_ASSEMBLY_PLATFORM_INVALID',
  SHAPER_REQUIRED: 'AIR_ASSEMBLY_SHAPER_REQUIRED',
  SHAPER_FAILED: 'AIR_ASSEMBLY_SHAPER_FAILED',
  FONT_OPEN_FAILED: 'AIR_ASSEMBLY_FONT_OPEN_FAILED',
  FONT_LOAD_FAILED: 'AIR_ASSEMBLY_FONT_LOAD_FAILED',
  FONT_NOT_READY: 'AIR_ASSEMBLY_FONT_NOT_READY',
  CSS_TEXT_INVALID: 'AIR_ASSEMBLY_CSS_TEXT_INVALID',
  WEBGL2_UNAVAILABLE: 'AIR_ASSEMBLY_WEBGL2_UNAVAILABLE',
  TEXTURE_MANAGER_FAILED: 'AIR_ASSEMBLY_TEXTURE_MANAGER_FAILED',
  RENDERER_FAILED: 'AIR_ASSEMBLY_RENDERER_FAILED',
  COMPOSITE_FAILED: 'AIR_ASSEMBLY_COMPOSITE_FAILED',
  RUNTIME_FAILED: 'AIR_ASSEMBLY_RUNTIME_FAILED',
  IMAGE_DECODE_FAILED: 'AIR_ASSEMBLY_IMAGE_DECODE_FAILED',
  IMAGE_NOT_READY: 'AIR_ASSEMBLY_IMAGE_NOT_READY',
  SVG_DECODE_FAILED: 'AIR_ASSEMBLY_SVG_DECODE_FAILED',
  SVG_NOT_READY: 'AIR_ASSEMBLY_SVG_NOT_READY',
  LAYOUT_WASM_FAILED: 'AIR_ASSEMBLY_LAYOUT_WASM_FAILED',
  LAYOUT_WASM_NOT_READY: 'AIR_ASSEMBLY_LAYOUT_WASM_NOT_READY',
  LAYOUT_CORE_BINDING_INVALID: 'AIR_ASSEMBLY_LAYOUT_CORE_BINDING_INVALID',
  LAYOUT_CORE_BINDING_CONFLICT: 'AIR_ASSEMBLY_LAYOUT_CORE_BINDING_CONFLICT',
  BROWSER_ENV_REQUIRED: 'AIR_ASSEMBLY_BROWSER_ENV_REQUIRED',
  BROWSER_HOST_FAILED: 'AIR_ASSEMBLY_BROWSER_HOST_FAILED',
});

export class AirAssemblyError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'AirAssemblyError';
    this.code = code;
    this.errorCode = code;
    if (details && typeof details === 'object') {
      this.details = details;
      if (details.cause !== undefined) this.cause = details.cause;
    }
  }
}

export function airAssemblyError(code, message, details = undefined) {
  return new AirAssemblyError(code, message, details);
}

export function errorMessage(err) {
  if (err && typeof err.message === 'string') return err.message;
  return String(err);
}
