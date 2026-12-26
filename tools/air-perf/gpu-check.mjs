/**
 * Hardware GPU renderer detection (WebGL2 + WEBGL_debug_renderer_info).
 * Pure functions + a self-contained page function (safe for page.evaluate / addInitScript).
 */

export const SOFTWARE_RENDERER_PATTERN = /swiftshader|llvmpipe|software|basic render|lavapipe/i;

export function isHardwareGpuRenderer(rendererString) {
  if (typeof rendererString !== 'string') return false;
  const trimmed = rendererString.trim();
  if (trimmed.length === 0) return false;
  if (trimmed === 'unknown' || trimmed === 'unavailable-webgl2') return false;
  return !SOFTWARE_RENDERER_PATTERN.test(trimmed);
}

/**
 * Runs inside the browser page. Must stay self-contained (no outer closure references).
 */
export function readWebglRendererInPage() {
  const softwareRe = /swiftshader|llvmpipe|software|basic render|lavapipe/i;
  let canvas = null;
  let gl = null;
  try {
    canvas = document.createElement('canvas');
    canvas.width = 4;
    canvas.height = 4;
    gl = canvas.getContext('webgl2', {
      powerPreference: 'high-performance',
      failIfMajorPerformanceCaveat: false,
    });
  } catch (err) {
    return {
      renderer: 'unavailable-webgl2',
      vendor: null,
      version: null,
      shadingLanguageVersion: null,
      hasDebugRendererInfo: false,
      webgl2: false,
      isHardwareGpu: false,
      error: err && err.message ? String(err.message) : String(err),
    };
  }
  if (!gl) {
    return {
      renderer: 'unavailable-webgl2',
      vendor: null,
      version: null,
      shadingLanguageVersion: null,
      hasDebugRendererInfo: false,
      webgl2: false,
      isHardwareGpu: false,
      error: 'webgl2-context-unavailable',
    };
  }
  let renderer = 'unknown';
  let vendor = 'unknown';
  let hasDebugRendererInfo = false;
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (ext) {
      hasDebugRendererInfo = true;
      const r = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
      const v = gl.getParameter(ext.UNMASKED_VENDOR_WEBGL);
      renderer = typeof r === 'string' && r.trim() ? r : 'unknown';
      vendor = typeof v === 'string' && v.trim() ? v : 'unknown';
    }
  } catch (err) {
    renderer = 'unknown';
  }
  let version = null;
  let shadingLanguageVersion = null;
  try { version = gl.getParameter(gl.VERSION); } catch { /* ignore */ }
  try { shadingLanguageVersion = gl.getParameter(gl.SHADING_LANGUAGE_VERSION); } catch { /* ignore */ }
  const isHardwareGpu = renderer !== 'unknown' && renderer !== 'unavailable-webgl2'
    && renderer.trim().length > 0 && !softwareRe.test(renderer);
  try {
    const lose = gl.getExtension('WEBGL_lose_context');
    if (lose) lose.loseContext();
  } catch { /* ignore */ }
  return {
    renderer,
    vendor,
    version: typeof version === 'string' ? version : null,
    shadingLanguageVersion: typeof shadingLanguageVersion === 'string' ? shadingLanguageVersion : null,
    hasDebugRendererInfo,
    webgl2: true,
    isHardwareGpu,
  };
}
