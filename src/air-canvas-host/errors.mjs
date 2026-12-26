// Structured error codes and factory shared by the host canvas backend and texture presenter.
// Pure JS: zero host globals, zero Node imports.

export const CANVAS_HOST_ERROR_CODES = Object.freeze({
  INVALID_OPTIONS: 'ERR_AIR_CANVAS_INVALID_OPTIONS',
  INVALID_ELEMENT: 'ERR_AIR_CANVAS_INVALID_ELEMENT',
  FACTORY_MISSING: 'ERR_AIR_CANVAS_FACTORY_MISSING',
  FACTORY_FAILED: 'ERR_AIR_CANVAS_FACTORY_FAILED',
  CONTEXT_2D_UNAVAILABLE: 'ERR_AIR_CANVAS_2D_UNAVAILABLE',
  WEBGL2_UNAVAILABLE: 'ERR_AIR_CANVAS_WEBGL2_UNAVAILABLE',
  TO_DATA_URL_UNSUPPORTED: 'ERR_AIR_CANVAS_TO_DATA_URL_UNSUPPORTED',
  TO_DATA_URL_FAILED: 'ERR_AIR_CANVAS_TO_DATA_URL_FAILED',
  SIZE_SYNC_FAILED: 'ERR_AIR_CANVAS_SIZE_SYNC_FAILED',
  INVALID_SIZE: 'ERR_AIR_CANVAS_INVALID_SIZE',
  SIZE_EXCEEDED: 'ERR_AIR_CANVAS_SIZE_EXCEEDED',
  GL_REQUIRED: 'ERR_AIR_CANVAS_GL_REQUIRED',
  BACKING_UNAVAILABLE: 'ERR_AIR_CANVAS_BACKING_UNAVAILABLE',
  INVALID_BACKEND: 'ERR_AIR_CANVAS_INVALID_BACKEND',
  UPLOAD_FAILED: 'ERR_AIR_CANVAS_UPLOAD_FAILED',
  TEXTURE_NOT_READY: 'ERR_AIR_CANVAS_TEXTURE_NOT_READY',
  DRAW_TARGET_UNSUPPORTED: 'ERR_AIR_CANVAS_DRAW_TARGET_UNSUPPORTED',
  DRAW_FAILED: 'ERR_AIR_CANVAS_DRAW_FAILED',
  DISPOSED: 'ERR_AIR_CANVAS_DISPOSED',
});

export function createCanvasHostError(Ctor, code, message, details, cause) {
  const ErrorCtor = typeof Ctor === 'function' ? Ctor : Error;
  const err = new ErrorCtor(message);
  err.name = 'AirCanvasHostError';
  err.code = code;
  if (details && typeof details === 'object') {
    err.details = { ...details };
    for (const [key, value] of Object.entries(details)) {
      if (err[key] === undefined) err[key] = value;
    }
  } else {
    err.details = {};
  }
  if (cause !== undefined) {
    err.cause = cause;
  }
  return err;
}
