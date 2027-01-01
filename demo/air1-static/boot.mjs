/**
 * AIR1 static demo boot (browser ESM, zero Node imports).
 *
 * Mounts the merged AIR1 runtime assembly over `air-platform` `createBrowserHost(env)` via
 * `browserBootstrapAir1`. The boot loads the unified persistent core
 * `crates/audit-core/dist/audit_core.wasm` (ABI 5, with its `.wasm.br` twin
 * `crates/audit-core/dist/audit_core.wasm.br` fallback through the web-boot wasm loader),
 * validates it with `loadCoreWasmAsync`, and forwards the single shared instance handle as
 * `unifiedCore` so layout, style, render-plan and font `fs_*` shaping all run on the same
 * instance/linear memory. Runtime CSS is supplied as precompiled APR1 bytes
 * (`DEMO_PRECOMPILED_RULES_BASE64` = `bakeCssTextsToPrecompiled(DEMO_CSS_TEXTS)`), never as
 * runtime-compiled CSS text. The host environment explicitly wires browser globals into the
 * boundary expected by `browser-host.mjs` (`document` for `air-canvas` creation, `window`,
 * `performance`, rAF/cAF, `FontFace`, `ResizeObserver`, `fetch`, `Blob`, `createImageBitmap`,
 * `realDocument` for offscreen glyph canvases and `document.fonts`, `globalThis` for
 * `__audit`).
 *
 * Sample UI is parsed into the engine's VirtualDocument (`options.html`), never the host DOM:
 *   - dark background #12121e covering the 800x600 viewport
 *   - rounded coral box and rounded teal box
 *   - horizontal linear-gradient box (#ffbe0b -> #fb5607)
 *   - bordered navy box with cream 8px border
 *   - overflow:hidden container with an overflowing purple child
 *   - overlapping cyan (opacity 0.85) and yellow boxes
 *   - text label + badge when a real font face is available (served over HTTP or system candidate
 *     probed via local URL paths configured by the runner; skipped with reason otherwise)
 *
 * Diagnostics surface:
 *   - `window.__audit` (published by browser host on every frame)
 *   - `window.__airDemoState` (plain JSON state + glInfo + sample spec + last render result)
 *   - `document.documentElement.dataset.airDemoState` ("ready" | "error") and `data-air-demo-evidence`
 *     (base64 of UTF-8 JSON evidence so `--dump-dom` also exposes it inside an attribute of `<html>`,
 *     never a visible element).
 *   - `window.__airDemoReady` set to true once >=2 frames have rendered cleanly.
 */

import { browserBootstrapAir1 } from '../../src/air-assembly/browser-bootstrap.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { createBrowserHost, SCREEN_CANVAS_ID } from '../../src/air-platform/browser-host.mjs';
import { validatePlatform } from '../../src/air-contracts/platform-contract.mjs';
import { loadCoreWasmAsync } from '../../src/air-kernel-core/core-loader.mjs';
import { fetchWasmWithLoader } from '../../src/air-web-boot/resources.mjs';

export const AIR_DEMO_VERSION = 'air1-static-demo/1';
export const AIR_DEMO_VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });
export const AIR_DEMO_COLORS = Object.freeze({
  background: [0x12, 0x12, 0x1e, 255],
  coral: [0xe6, 0x39, 0x46, 255],
  teal: [0x2a, 0x9d, 0x8f, 255],
  gradientStart: [0xff, 0xbe, 0x0b, 255],
  gradientEnd: [0xfb, 0x56, 0x07, 255],
  navy: [0x1d, 0x35, 0x57, 255],
  borderCream: [0xf1, 0xfa, 0xee, 255],
  clipBoxBg: [0x22, 0x23, 0x3b, 255],
  clipChildPurple: [0x9b, 0x5d, 0xe5, 255],
  overlapCyan: [0x00, 0xbb, 0xf9, 255],
  overlapYellow: [0xfe, 0xe4, 0x40, 255],
  textColor: [0xf8, 0xf9, 0xfa, 255],
});

export const CORE_WASM_RELATIVE_PATH = 'crates/audit-core/dist/audit_core.wasm';
export const CORE_WASM_BR_RELATIVE_PATH = 'crates/audit-core/dist/audit_core.wasm.br';
export const DEFAULT_CORE_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url).href;
export const DEFAULT_CORE_BR_URL = new URL('../../crates/audit-core/dist/audit_core.wasm.br', import.meta.url).href;

export const DEFAULT_FONT_MANIFEST_URL = '/__fonts/manifest.json';

export const DEFAULT_FONT_CANDIDATE_URLS = Object.freeze([
  '/__fonts/arial.ttf',
  '/__fonts/segoeui.ttf',
  '/__fonts/calibri.ttf',
]);

export function buildDemoHtml({ includeText = true, textFamily = 'AirDemoSans' } = {}) {
  const c = AIR_DEMO_COLORS;
  const rgb = (rgba) => `rgb(${rgba[0]}, ${rgba[1]}, ${rgba[2]})`;
  const parts = [
    `<div id="air-demo-stage" style="position:absolute;left:0;top:0;width:800px;height:600px;background-color:${rgb(c.background)};overflow:hidden">`,
    `<div id="rounded-coral" style="position:absolute;left:40px;top:40px;width:180px;height:120px;background-color:${rgb(c.coral)};border-radius:16px"></div>`,
    `<div id="rounded-teal" style="position:absolute;left:260px;top:40px;width:180px;height:120px;background-color:${rgb(c.teal)};border-radius:24px"></div>`,
    `<div id="gradient-box" style="position:absolute;left:480px;top:40px;width:280px;height:120px;background-image:linear-gradient(90deg, ${rgb(c.gradientStart)}, ${rgb(c.gradientEnd)})"></div>`,
    `<div id="bordered-box" style="position:absolute;left:40px;top:200px;width:180px;height:120px;background-color:${rgb(c.navy)};border:8px solid ${rgb(c.borderCream)};box-sizing:border-box;border-radius:4px"></div>`,
    `<div id="clip-box" style="position:absolute;left:260px;top:200px;width:180px;height:120px;background-color:${rgb(c.clipBoxBg)};overflow:hidden;box-sizing:border-box">`,
    `<div id="clip-child" style="position:absolute;left:-40px;top:30px;width:220px;height:60px;background-color:${rgb(c.clipChildPurple)}"></div>`,
    '</div>',
    `<div id="overlap-back" style="position:absolute;left:480px;top:200px;width:160px;height:120px;background-color:${rgb(c.overlapCyan)};opacity:0.85"></div>`,
    `<div id="overlap-front" style="position:absolute;left:540px;top:240px;width:160px;height:110px;background-color:${rgb(c.overlapYellow)}"></div>`,
  ];
  if (includeText) {
    parts.push(
      `<div id="demo-label" style="position:absolute;left:40px;top:360px;width:700px;height:48px;color:${rgb(c.textColor)};font-size:30px;line-height:40px;font-family:${textFamily}">AIR1 WebGL2 Demo 2026</div>`,
      `<div id="demo-sub" style="position:absolute;left:40px;top:420px;width:700px;height:36px;color:${rgb(c.textColor)};font-size:22px;line-height:32px;font-family:${textFamily}">Box gradient clip border overlap</div>`,
    );
  }
  parts.push('</div>');
  return parts.join('');
}

export const DEMO_CSS_TEXTS = Object.freeze([
  'html, body { margin: 0; padding: 0; width: 800px; height: 600px; background-color: #12121e; overflow: hidden; }',
  '#air-demo-stage { position: absolute; left: 0; top: 0; width: 800px; height: 600px; overflow: hidden; }',
]);

// Base64 of encodePrecompiledRules(bakeCssTextsToPrecompiledTable(DEMO_CSS_TEXTS).table).
// Re-bake with tools/air-compiler/bake-rules.mjs if DEMO_CSS_TEXTS changes.
const DEMO_PRECOMPILED_RULES_BASE64 = 'QVBSMQEAAAABAAAAAgAAAAAAAAABAAAAAAAAAAABAAAACgAAAGgAdABtAGwALAAgAGIAbwBkAHkAAgAAAAIAAAAAAAAAAAEAAAAAAQAAAAMAAAAAAAAAAAEAAAAAAQAAAAQAAAAAAAAAAAEAAAAEAAAASABUAE0ATAAAAAAAAgAAAAAAAAAAAQAAAAABAAAAAwAAAAAAAAAAAQAAAAABAAAABAAAAAAAAAAAAQAAAAQAAABCAE8ARABZAAAAAAAGAAAABgAAAG0AYQByAGcAaQBuAAEAAAAwAAAHAAAAcABhAGQAZABpAG4AZwABAAAAMAAABQAAAHcAaQBkAHQAaAAFAAAAOAAwADAAcAB4AAAGAAAAaABlAGkAZwBoAHQABQAAADYAMAAwAHAAeAAAEAAAAGIAYQBjAGsAZwByAG8AdQBuAGQALQBjAG8AbABvAHIABwAAACMAMQAyADEAMgAxAGUAAAgAAABvAHYAZQByAGYAbABvAHcABgAAAGgAaQBkAGQAZQBuAAAAAAAAAAAAAAABAAAAAAAAAAAAAAACCgAAAGgAdABtAGwALAAgAGIAbwBkAHkAAAABAQAAAAAAAAAAAAAADwAAACMAYQBpAHIALQBkAGUAbQBvAC0AcwB0AGEAZwBlAAEAAAACAQAAAAAAAAAAAAAAAAEAAAADAQAAAAAAAAAAAAAAAAEAAAAGAQAAAAAAAAAAAAAADgAAAGEAaQByAC0AZABlAG0AbwAtAHMAdABhAGcAZQAAAAAABgAAAAgAAABwAG8AcwBpAHQAaQBvAG4ACAAAAGEAYgBzAG8AbAB1AHQAZQAABAAAAGwAZQBmAHQAAQAAADAAAAMAAAB0AG8AcAABAAAAMAAABQAAAHcAaQBkAHQAaAAFAAAAOAAwADAAcAB4AAAGAAAAaABlAGkAZwBoAHQABQAAADYAMAAwAHAAeAAACAAAAG8AdgBlAHIAZgBsAG8AdwAGAAAAaABpAGQAZABlAG4AAAABAAAAAAAAAAAAAAAAAAAAAADwPwIPAAAAIwBhAGkAcgAtAGQAZQBtAG8ALQBzAHQAYQBnAGUAAAA=';

export function getDemoPrecompiledRules() {
  const binary = atob(DEMO_PRECOMPILED_RULES_BASE64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * Expected screen-space pixel probes derived from `buildDemoHtml` geometry (CSS px, dpr=1).
 * Gradient t is measured with shader formula:
 *   90deg -> dir = (1, 0), len = width = 280; vLocalPx = xInBox - 140 => t = (x - 480)/280.
 */
export function buildExpectedPixelProbes() {
  const c = AIR_DEMO_COLORS;
  const probes = [
    { name: 'background-top-strip', x: 400, y: 12, expected: c.background, tolerance: 8, kind: 'solid' },
    { name: 'background-bottom-strip', x: 400, y: 590, expected: c.background, tolerance: 8, kind: 'solid' },
    { name: 'rounded-coral-center', x: 130, y: 100, expected: c.coral, tolerance: 8, kind: 'solid' },
    { name: 'rounded-teal-center', x: 350, y: 100, expected: c.teal, tolerance: 8, kind: 'solid' },
    { name: 'bordered-box-fill', x: 130, y: 260, expected: c.navy, tolerance: 8, kind: 'solid' },
    { name: 'bordered-box-top-border', x: 130, y: 204, expected: c.borderCream, tolerance: 8, kind: 'solid' },
    { name: 'bordered-box-left-border', x: 44, y: 260, expected: c.borderCream, tolerance: 8, kind: 'solid' },
    { name: 'clip-container-bg', x: 280, y: 300, expected: c.clipBoxBg, tolerance: 8, kind: 'solid' },
    { name: 'clip-child-visible-inside', x: 350, y: 260, expected: c.clipChildPurple, tolerance: 8, kind: 'solid' },
    // Clip container spans x in [260, 440); the purple child starts at left:-40px
    // so it overflows to x=220. Probe x=235 sits in that overflow strip: left of
    // the container, inside the unclipped child, so only background shows when
    // clipping works.
    { name: 'clip-child-overflow-culled-left', x: 235, y: 260, expected: c.background, tolerance: 8, kind: 'solid' },
    {
      name: 'overlap-cyan-alpha-blended',
      x: 500,
      y: 220,
      // alpha=0.85 cyan over #12121e background:
      // R = round(0*0.85 + 18*0.15) = 3, G = round(187*0.85 + 18*0.15) = 162, B = round(249*0.85 + 30*0.15) = 216.
      expected: [3, 162, 216, 255],
      tolerance: 6,
      kind: 'alpha-blend',
    },
    { name: 'overlap-yellow-front', x: 620, y: 300, expected: c.overlapYellow, tolerance: 8, kind: 'solid' },
  ];

  for (const [name, x, t] of [
    ['gradient-left-stop', 508, (508 - 480) / 280],
    ['gradient-mid-stop', 620, (620 - 480) / 280],
    ['gradient-right-stop', 732, (732 - 480) / 280],
  ]) {
    const expected = [0, 1, 2, 3].map((ch) => Math.round(
      c.gradientStart[ch] + (c.gradientEnd[ch] - c.gradientStart[ch]) * t,
    ));
    probes.push({ name, x, y: 100, expected, tolerance: 10, kind: 'gradient', t });
  }
  return probes;
}

/**
 * Build the injected environment for `createBrowserHost(env)` from explicit browser capabilities.
 */
export function createBrowserEnvFromGlobals(globals, { documentRef, windowRef } = {}) {
  const g = globals || globalThis;
  const doc = documentRef || g.document;
  const win = windowRef || g.window || g;
  if (!doc || typeof doc.createElement !== 'function') {
    throw new Error('createBrowserEnvFromGlobals: browser document with createElement is required');
  }
  const env = {
    document: doc,
    realDocument: doc,
    window: win,
    globalThis: g,
    performance: g.performance,
    requestAnimationFrame: (cb) => (win.requestAnimationFrame || g.requestAnimationFrame).call(win, cb),
    cancelAnimationFrame: (id) => (win.cancelAnimationFrame || g.cancelAnimationFrame).call(win, id),
    FontFace: g.FontFace,
    ResizeObserver: g.ResizeObserver,
    Blob: g.Blob,
    fetch: (url, init) => g.fetch(url, init),
  };
  const loc = (win && win.location) || g.location;
  if (loc) env.location = loc;
  if (typeof g.createImageBitmap === 'function') env.createImageBitmap = (blob) => g.createImageBitmap(blob);
  return env;
}

export function readGlRendererInfo(gl) {
  if (!gl || typeof gl.getParameter !== 'function') return null;
  const safeGet = (pname) => {
    try {
      const value = gl.getParameter(pname);
      return typeof value === 'string' ? value : null;
    } catch (_err) {
      return null;
    }
  };
  let unmaskedVendor = null;
  let unmaskedRenderer = null;
  try {
    const ext = typeof gl.getExtension === 'function' ? gl.getExtension('WEBGL_debug_renderer_info') : null;
    if (ext) {
      unmaskedVendor = safeGet(ext.UNMASKED_VENDOR_WEBGL);
      unmaskedRenderer = safeGet(ext.UNMASKED_RENDERER_WEBGL);
    }
  } catch (_err) {
    // Extension optional.
  }
  return {
    version: safeGet(gl.VERSION),
    shadingLanguageVersion: safeGet(gl.SHADING_LANGUAGE_VERSION),
    vendor: safeGet(gl.VENDOR),
    renderer: safeGet(gl.RENDERER),
    unmaskedVendor,
    unmaskedRenderer,
  };
}

/**
 * Fetch the unified `audit_core.wasm` bytes through the shared web-boot wasm
 * loader (plain preferred, `.wasm.br` twin fallback with the injected
 * DecompressionStream / brotli decompressor, wasm magic checked). Fail-closed:
 * a missing plain and brotli payload throws a typed AIR_WEB_BOOT_WASM_* error.
 */
export async function fetchCoreWasm(fetchFn, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const coreUrl = typeof opts.coreUrl === 'string' && opts.coreUrl.trim() !== ''
    ? opts.coreUrl.trim()
    : DEFAULT_CORE_URL;
  const meta = { maxBytes: 64 * 1024 * 1024, preferBr: true };
  if (typeof opts.DecompressionStream === 'function') meta.DecompressionStream = opts.DecompressionStream;
  if (typeof opts.decompressBrotli === 'function') meta.decompressBrotli = opts.decompressBrotli;
  if (typeof opts.decompressBr === 'function') meta.decompressBr = opts.decompressBr;
  return fetchWasmWithLoader(coreUrl, meta, {
    fetchBytes: (url) => fetchFn(url),
  });
}

async function resolveOptionalFont(fetchFn, urls) {
  // Preferred path: query the server manifest so only fonts that exist on this host are requested
  // (avoids 404 network console errors in Chrome when a candidate font is absent).
  try {
    const manifestRes = await fetchFn(DEFAULT_FONT_MANIFEST_URL);
    if (manifestRes && manifestRes.ok === true && typeof manifestRes.json === 'function') {
      const manifest = await manifestRes.json();
      if (manifest && Array.isArray(manifest.fonts)) {
        for (const name of manifest.fonts) {
          if (typeof name !== 'string' || !/^[A-Za-z0-9_-]+\.(ttf|otf)$/.test(name)) continue;
          const url = `/__fonts/${name}`;
          try {
            const res = await fetchFn(url);
            if (res && res.ok !== false) {
              const bytes = new Uint8Array(await res.arrayBuffer());
              if (bytes.byteLength > 1024) return { url, bytes };
            }
          } catch {
            // Try next manifest entry.
          }
        }
        return null;
      }
    }
  } catch {
    // Manifest endpoint absent (e.g. external static host); fall back to candidate URLs.
  }

  for (const url of urls) {
    try {
      const res = await fetchFn(url);
      if (!res || res.ok === false) continue;
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength > 1024) return { url, bytes };
    } catch (_err) {
      // Try next candidate.
    }
  }
  return null;
}

function base64FromUtf8(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function writeEvidenceAttribute(doc, payload) {
  if (!doc || !doc.documentElement || typeof doc.documentElement.setAttribute !== 'function') return false;
  try {
    doc.documentElement.setAttribute('data-air-demo-state', payload.status);
    doc.documentElement.setAttribute('data-air-demo-evidence', base64FromUtf8(JSON.stringify(payload)));
    if (doc.documentElement.dataset) doc.documentElement.dataset.airDemoState = payload.status;
    return true;
  } catch (_err) {
    return false;
  }
}

function collectDomEvidenceShallow(doc) {
  const out = { canvasCount: 0, nonScriptElementsInBody: [], visibleNonCanvasHint: [] };
  if (!doc) return out;
  const canvases = typeof doc.getElementsByTagName === 'function' ? doc.getElementsByTagName('canvas') : [];
  out.canvasCount = canvases ? canvases.length : 0;
  const bodyChildren = doc.body && doc.body.children ? Array.from(doc.body.children) : [];
  for (const el of bodyChildren) {
    const tag = String(el.tagName || '').toUpperCase();
    if (tag !== 'SCRIPT' && tag !== 'CANVAS') out.nonScriptElementsInBody.push(tag);
  }
  return out;
}

/**
 * Boot the demo in a browser page. Injectable `deps` allows pure-Node unit testing without a browser.
 */
export async function bootAir1StaticDemo(deps = {}) {
  const g = deps.globalThis || globalThis;
  const doc = deps.document || g.document;
  const win = deps.window || g.window || g;
  const params = new URLSearchParams((win.location && win.location.search) || '');
  const coreUrl = params.get('core') || deps.coreUrl || DEFAULT_CORE_URL;
  const fontUrls = deps.fontUrls || DEFAULT_FONT_CANDIDATE_URLS;
  const fetchFn = deps.fetch || g.fetch.bind(g);
  const minFrames = Number.isInteger(deps.minFrames) && deps.minFrames >= 2 ? deps.minFrames : 3;

  const state = {
    version: AIR_DEMO_VERSION,
    status: 'booting',
    ready: false,
    framesRendered: 0,
    error: null,
    errorCode: null,
    coreUrl,
    core: { loaded: false, url: null, source: null, capabilities: null },
    font: { loaded: false, url: null, bytes: null, reason: null },
    glInfo: null,
    viewport: { ...AIR_DEMO_VIEWPORT },
    expectedProbes: buildExpectedPixelProbes(),
    canvasCountHint: 0,
    nonScriptElementsInBody: [],
    diagnostics: null,
    lastRenderResult: null,
    assemblyVersion: null,
    platformMethodCount: 0,
    hostCanvasId: null,
  };

  const publishState = (statusOverride) => {
    if (statusOverride) state.status = statusOverride;
    g.__airDemoState = state;
    writeEvidenceAttribute(doc, {
      schema: AIR_DEMO_VERSION,
      status: state.status,
      ready: state.ready,
      framesRendered: state.framesRendered,
      error: state.error,
      errorCode: state.errorCode,
      glInfo: state.glInfo,
      core: state.core,
      coreUrl: state.coreUrl,
      font: { loaded: state.font.loaded, url: state.font.url, reason: state.font.reason },
      viewport: state.viewport,
      expectedProbes: state.expectedProbes,
      canvasCountHint: state.canvasCountHint,
      nonScriptElementsInBody: state.nonScriptElementsInBody,
      diagnostics: state.diagnostics,
    });
  };

  g.__airDemoReady = false;
  publishState('booting');

  let handle = null;
  try {
    const env = deps.env || createBrowserEnvFromGlobals(g, { documentRef: doc, windowRef: win });
    const host = deps.host || createBrowserHost(env);
    const platformCheck = validatePlatform(host);
    state.platformMethodCount = 13 - platformCheck.missing.length;
    if (!platformCheck.ok) throw new Error(`browser host failed platform contract: ${platformCheck.missing.join(', ')}`);

    // Pin the browser canvas backing store and CSS box to 800x600 before WebGL context creation.
    const screenCanvas = host.getScreenCanvas();
    state.hostCanvasId = screenCanvas.id || SCREEN_CANVAS_ID;
    screenCanvas.width = AIR_DEMO_VIEWPORT.width;
    screenCanvas.height = AIR_DEMO_VIEWPORT.height;
    if (screenCanvas.style) {
      screenCanvas.style.display = 'block';
      screenCanvas.style.position = 'fixed';
      screenCanvas.style.left = '0px';
      screenCanvas.style.top = '0px';
      screenCanvas.style.width = `${AIR_DEMO_VIEWPORT.width}px`;
      screenCanvas.style.height = `${AIR_DEMO_VIEWPORT.height}px`;
    }

    const disableFont = deps.disableFont === true || params.get('disableFont') === '1';
    const fontHit = disableFont ? null : await resolveOptionalFont(fetchFn, fontUrls);
    const fontFamily = 'AirDemoSans';
    if (fontHit) {
      state.font = { loaded: true, url: fontHit.url, bytes: fontHit.bytes.byteLength, reason: null };
    } else {
      state.font = {
        loaded: false,
        url: null,
        bytes: null,
        reason: 'no free/loadable TTF candidate served at configured URLs; text skipped (boxes/gradient/clip/border/overlap only)',
      };
    }

    const sampleHtml = buildDemoHtml({ includeText: Boolean(fontHit), textFamily: fontFamily });

    // Load + validate the unified ABI 5 core once; the single instance/memory serves
    // layout, style, render-plan and font `fs_*` shaping (fontBytes open a face in the
    // shared core shaper via the FONT capability namespace).
    let unifiedCore = deps.unifiedCore || null;
    let fetchedCore = null;
    if (unifiedCore === null) {
      if (deps.coreWasmBytes !== undefined && deps.coreWasmBytes !== null) {
        fetchedCore = { bytes: deps.coreWasmBytes, url: coreUrl, source: 'injected' };
      } else {
        fetchedCore = await fetchCoreWasm(fetchFn, {
          coreUrl,
          DecompressionStream: g.DecompressionStream || deps.DecompressionStream,
          decompressBrotli: deps.decompressBrotli,
          decompressBr: deps.decompressBr,
        });
      }
      unifiedCore = await loadCoreWasmAsync({ wasmBytes: fetchedCore.bytes });
    }
    state.core = {
      loaded: true,
      url: fetchedCore ? (fetchedCore.url || coreUrl) : coreUrl,
      source: fetchedCore ? (fetchedCore.source || 'plain') : 'injected',
      capabilities: unifiedCore.capabilities,
      ...(fetchedCore && typeof fetchedCore.compressedBytes === 'number' ? { compressedBytes: fetchedCore.compressedBytes } : {}),
      ...(fetchedCore && typeof fetchedCore.decompressedBytes === 'number' ? { decompressedBytes: fetchedCore.decompressedBytes } : {}),
    };

    const precompiledRules = deps.precompiledRules !== undefined && deps.precompiledRules !== null
      ? deps.precompiledRules
      : getDemoPrecompiledRules();

    // Use browserBootstrapAir1 (wires createBrowserHost + createAir1RuntimeAssembly). Explicitly pass
    // the prebuilt host so getScreenCanvas / getWebGL2Context share the 800x600-pinned canvas.
    handle = browserBootstrapAir1({
      host,
      env,
      html: sampleHtml,
      precompiledRules,
      viewport: { ...AIR_DEMO_VIEWPORT },
      ...(win && win.location && typeof win.location.href === 'string' ? { baseUrl: win.location.href } : {}),
      unifiedCore,
      ...(fontHit ? { fontBytes: fontHit.bytes, fontFamily } : { fontFamily }),
    });
    // Expose createAir1RuntimeAssembly reference on the state marker for auditability of the module pair.
    state.usesCreateAir1RuntimeAssembly = typeof createAir1RuntimeAssembly === 'function';
    state.assemblyVersion = handle.version;

    const fontResult = await handle.ready;
    if (fontHit && (!fontResult || fontResult.ok !== true)) {
      throw handle.fontError || new Error('font registration failed');
    }
    state.font.registered = Boolean(fontResult && fontResult.ok !== false);

    const gl = host.getWebGL2Context();
    if (screenCanvas.width !== AIR_DEMO_VIEWPORT.width || screenCanvas.height !== AIR_DEMO_VIEWPORT.height) {
      screenCanvas.width = AIR_DEMO_VIEWPORT.width;
      screenCanvas.height = AIR_DEMO_VIEWPORT.height;
    }
    state.glInfo = readGlRendererInfo(gl);

    // Render initial frame synchronously after font readiness, then drive real dirty frames across
    // rAF boundaries until at least minFrames have rendered with zero failed frames.
    const first = handle.renderFrame(performanceNow(env));
    state.lastRenderResult = first;
    const readStatsNow = () => (typeof handle.getStats === 'function' ? handle.getStats() : null);
    const syncFrameCounters = () => {
      const s = readStatsNow();
      if (s) {
        state.framesRendered = s.renderedFrames;
        state.framesAttempted = s.framesAttempted;
        state.failedFrames = s.failedFrames;
      }
      return s;
    };
    syncFrameCounters();

    const stageNode = typeof handle.doc.getElementById === 'function' ? handle.doc.getElementById('air-demo-stage') : null;
    let guard = 0;
    while (state.framesRendered < minFrames && guard < 24) {
      guard += 1;
      if (stageNode) handle.runtime.handleDirty([{ node: stageNode, mask: null }]);
      const res = handle.renderFrame(performanceNow(env));
      state.lastRenderResult = res;
      syncFrameCounters();
      await new Promise((resolve) => env.requestAnimationFrame(() => resolve()));
      syncFrameCounters();
    }

    // One more rAF boundary so the final GL back buffer is presented to the compositor.
    await new Promise((resolve) => env.requestAnimationFrame(() => resolve()));

    const diag = handle.diagnostics();
    state.diagnostics = JSON.parse(JSON.stringify(diag));
    state.canvasCountHint = doc.getElementsByTagName ? doc.getElementsByTagName('canvas').length : 1;
    const domHint = collectDomEvidenceShallow(doc);
    state.nonScriptElementsInBody = domHint.nonScriptElementsInBody;
    state.stats = handle.getStats();

    syncFrameCounters();
    if (state.failedFrames > 0 || state.framesRendered < minFrames) {
      throw new Error(`AIR1 frame loop incomplete: renderedFrames=${state.framesRendered} failedFrames=${state.failedFrames}`);
    }
    if (!state.diagnostics || state.diagnostics.error || state.diagnostics.ready !== true) {
      throw new Error(`AIR1 diagnostics not ready or frame error: ${state.diagnostics ? state.diagnostics.error : 'missing'}`);
    }

    state.ready = true;
    publishState('ready');
    g.__airDemoReady = true;
    g.__airDemoHandle = handle;
    return { ok: true, state, handle };
  } catch (err) {
    state.ready = false;
    state.error = err && err.message ? String(err.message) : String(err);
    state.errorCode = err && err.code ? String(err.code) : null;
    try {
      state.diagnostics = handle && typeof handle.diagnostics === 'function' ? JSON.parse(JSON.stringify(handle.diagnostics())) : null;
    } catch (_diagErr) {
      state.diagnostics = null;
    }
    publishState('error');
    g.__airDemoReady = false;
    return { ok: false, error: state.error, state };
  }
}

function performanceNow(env) {
  return env && env.performance && typeof env.performance.now === 'function' ? env.performance.now() : Date.now();
}

// Auto-boot when loaded as a module in a browser document (not when imported for unit tests in Node).
if (typeof document !== 'undefined' && typeof window !== 'undefined' && typeof window.location !== 'undefined') {
  bootAir1StaticDemo().catch((err) => {
    globalThis.__airDemoReady = false;
    globalThis.__airDemoState = {
      status: 'error',
      ready: false,
      error: err && err.message ? String(err.message) : String(err),
    };
    if (document.documentElement && typeof document.documentElement.setAttribute === 'function') {
      document.documentElement.setAttribute('data-air-demo-state', 'error');
    }
  });
}
