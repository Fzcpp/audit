import { buildExpectedPixelProbes } from '../../demo/air1-static/boot.mjs';

/**
 * Paint a synthetic 800x600 RGBA buffer matching `buildExpectedPixelProbes()` geometry so pure tests
 * exercise the real `decodePng` + pixel probe evaluator without a browser.
 */
export function makePassingImage(overrides = {}) {
  const width = 800;
  const height = 600;
  const data = new Uint8ClampedArray(width * height * 4);
  const fillRect = (x0, y0, w, h, rgba) => {
    for (let y = Math.max(0, y0); y < Math.min(height, y0 + h); y += 1) {
      for (let x = Math.max(0, x0); x < Math.min(width, x0 + w); x += 1) {
        const b = (y * width + x) * 4;
        data[b] = rgba[0];
        data[b + 1] = rgba[1];
        data[b + 2] = rgba[2];
        data[b + 3] = rgba[3];
      }
    }
  };

  // Background #12121e.
  fillRect(0, 0, width, height, [18, 18, 30, 255]);
  // Coral rounded approximated by inner fill (probes sample centers only).
  fillRect(40, 40, 180, 120, [0xe6, 0x39, 0x46, 255]);
  fillRect(260, 40, 180, 120, [0x2a, 0x9d, 0x8f, 255]);
  // Gradient columns matching probes.
  for (let x = 480; x < 760; x += 1) {
    const t = (x - 480) / 280;
    const r = Math.round(0xff + (0xfb - 0xff) * t);
    const g = Math.round(0xbe + (0x56 - 0xbe) * t);
    const b = Math.round(0x0b + (0x07 - 0x0b) * t);
    fillRect(x, 40, 1, 120, [r, g, b, 255]);
  }
  // Bordered navy box with cream 8px border.
  fillRect(40, 200, 180, 120, [0xf1, 0xfa, 0xee, 255]);
  fillRect(48, 208, 164, 104, [0x1d, 0x35, 0x57, 255]);
  // Clip container and clipped child.
  fillRect(260, 200, 180, 120, [0x22, 0x23, 0x3b, 255]);
  fillRect(260, 230, 180, 60, [0x9b, 0x5d, 0xe5, 255]);
  // Overlap cyan alpha-blended over bg and yellow front box.
  fillRect(480, 200, 160, 120, [3, 162, 216, 255]);
  fillRect(540, 240, 160, 110, [0xfe, 0xe4, 0x40, 255]);

  for (const key of Object.keys(overrides)) {
    // unused extension hook kept explicit
    void key;
  }
  return { width, height, data };
}

export function createValidDiagnostics() {
  return {
    engine: 'air-native',
    ready: true,
    frameCount: 3,
    layoutCount: 3,
    drawnBoxes: 10,
    drawnTextRuns: 0,
    drawnGlyphs: 0,
    drawCalls: 1,
    nonBlankSample: { alphaPixelRatio: 1 },
    renderedRuns: [
      { kind: 'box', rect: [40, 40, 180, 120], instanceIndex: 1 },
      { kind: 'box', rect: [260, 40, 180, 120], instanceIndex: 2 },
      { kind: 'box', rect: [40, 200, 180, 120], instanceIndex: 4 },
    ],
    lastFrame: {
      frameMs: 5,
      layoutMs: 1,
      buildMs: 1,
      uploadMs: 0.5,
      drawMs: 1.5,
      instanceCount: 11,
      drawCalls: 1,
      textureUploads: 0,
    },
    timing: {
      bootPrewarmMs: null,
      mountMs: 2,
      firstFrameMs: 30,
    },
    error: null,
    errorCount: 0,
    errorPhase: null,
  };
}

export function makePassingProbe(diagOverride) {
  const diag = diagOverride === undefined ? createValidDiagnostics() : diagOverride;
  return {
    canvasCount: 1,
    visibleCanvasCount: 1,
    canvasId: 'air-canvas',
    canvas: { id: 'air-canvas', width: 800, height: 600, clientWidth: 800, clientHeight: 600, rectWidth: 800, rectHeight: 600, visible: true },
    canvasWidth: 800,
    canvasHeight: 600,
    canvasClientWidth: 800,
    canvasClientHeight: 600,
    canvasVisible: true,
    canvases: [{ index: 0, tagName: 'CANVAS', id: 'air-canvas', width: 800, height: 600, clientWidth: 800, clientHeight: 600, rectWidth: 800, rectHeight: 600, visible: true }],
    visibleNonCanvasCount: 0,
    visibleNonCanvas: [],
    visibleNonCanvasTruncated: false,
    queryLog: [],
    queryLogSource: 'none',
    diagnosticsPresent: true,
    diagnostics: diag,
    diagnosticsSerializable: true,
    diagnosticsError: null,
    frameSamples: null,
    frameSamplesValid: true,
    consoleErrorCount: null,
  };
}
