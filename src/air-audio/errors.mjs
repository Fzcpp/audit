// Structured error codes and factory shared by the air-audio WebAudio shim.
// Pure JS: zero host globals, zero Node imports.

export const AIR_AUDIO_ERROR_CODES = Object.freeze({
  INVALID_OPTIONS: 'ERR_AIR_AUDIO_INVALID_OPTIONS',
  INVALID_ENV: 'ERR_AIR_AUDIO_INVALID_ENV',
  INVALID_WINDOW: 'ERR_AIR_AUDIO_INVALID_WINDOW',
  INVALID_ARGUMENT: 'ERR_AIR_AUDIO_INVALID_ARGUMENT',
  INVALID_STATE: 'ERR_AIR_AUDIO_INVALID_STATE',
  CLOSED: 'ERR_AIR_AUDIO_CLOSED',
  DISPOSED: 'ERR_AIR_AUDIO_DISPOSED',
  DECODE_UNAVAILABLE: 'ERR_AIR_AUDIO_DECODE_UNAVAILABLE',
  DECODE_FAILED: 'ERR_AIR_AUDIO_DECODE_FAILED',
  INVALID_NODE: 'ERR_AIR_AUDIO_INVALID_NODE',
  NOT_CONNECTED: 'ERR_AIR_AUDIO_NOT_CONNECTED',
  INVALID_LIFECYCLE: 'ERR_AIR_AUDIO_INVALID_LIFECYCLE',
});

export function createAirAudioError(Ctor, code, message, details, cause) {
  const ErrorCtor = typeof Ctor === 'function' ? Ctor : Error;
  let err;
  try {
    err = new ErrorCtor(message);
  } catch {
    err = new Error(message);
  }
  err.name = 'AirAudioError';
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
