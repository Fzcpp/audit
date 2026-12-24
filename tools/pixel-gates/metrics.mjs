// Pure pixel and geometry metric functions shared by run-pixel-gates.mjs and Node unit tests.
// Official vsChrome paint/blob algorithm mirrors typora c8b2f04 tools/render-golden.mjs:362-438
// verbatim (strong-gradient reference edges painted white on both images, pixelmatch
// threshold 0.12, 4-connected blobs of non-edge pixels with max RGB channel delta > blobDelta).
// No browser dependency; safe to import directly from Node.

export const OFFICIAL_GATE_THRESHOLDS = Object.freeze({
  paintMax: 0.005,
  blobMax: 16,
  blobDelta: 32,
  inkMax: 0.5,
  inkMassMax: 0.15,
  boxMaxDelta: 0.5,
  pixelmatchThreshold: 0.12,
  edgeGradientThreshold: 8,
});

export const IR_VS_OLD_THRESHOLDS = Object.freeze({
  deltaGt4Max: 0,
  maxDeltaMax: 2,
  deltaThreshold: 4,
});

function assertPngLike(png, label = 'png') {
  if (!png || !Number.isInteger(png.width) || !Number.isInteger(png.height) || png.width <= 0 || png.height <= 0) {
    throw new TypeError(`${label}: expected { width, height } with positive integer dimensions`);
  }
  if (!png.data || png.data.length !== png.width * png.height * 4) {
    throw new TypeError(`${label}: data length must be ${png.width * png.height * 4}`);
  }
}

function cloneData(data) {
  const copy = new Uint8Array(data.length);
  copy.set(data);
  return copy;
}

/**
 * Build the official reference strong-gradient edge mask:
 * for each pixel, compare with right (x+1, y) and down (x, y+1) neighbours only;
 * if max RGB channel diff > threshold (8), mark both endpoints as edge.
 */
export function buildReferenceEdgeMask(expectedPng, options = {}) {
  assertPngLike(expectedPng, 'expectedPng');
  const gradientThreshold = options.gradientThreshold === undefined
    ? OFFICIAL_GATE_THRESHOLDS.edgeGradientThreshold
    : options.gradientThreshold;
  const width = expectedPng.width;
  const height = expectedPng.height;
  const expected = expectedPng.data;
  const edge = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const at = index * 4;
      const check = (nx, ny) => {
        if (nx >= width || ny >= height) return;
        const next = ny * width + nx;
        const other = next * 4;
        const delta = Math.max(
          Math.abs(expected[at] - expected[other]),
          Math.abs(expected[at + 1] - expected[other + 1]),
          Math.abs(expected[at + 2] - expected[other + 2]),
        );
        if (delta > gradientThreshold) {
          edge[index] = 1;
          edge[next] = 1;
        }
      };
      check(x + 1, y);
      check(x, y + 1);
    }
  }
  return edge;
}

export function whitenEdgePixels(actualData, expectedData, edge) {
  for (let index = 0; index < edge.length; index += 1) {
    if (!edge[index]) continue;
    const at = index * 4;
    for (const data of [actualData, expectedData]) {
      data[at] = 255;
      data[at + 1] = 255;
      data[at + 2] = 255;
      data[at + 3] = 255;
    }
  }
}

export function largestBlobSize(diffMask, width, height) {
  let largest = 0;
  let blobCount = 0;
  let areaPixels = 0;
  const seen = new Uint8Array(diffMask.length);
  const stack = [];
  for (let start = 0; start < diffMask.length; start += 1) {
    if (!diffMask[start] || seen[start]) continue;
    blobCount += 1;
    let size = 0;
    stack.length = 0;
    stack.push(start);
    seen[start] = 1;
    while (stack.length) {
      const index = stack.pop();
      size += 1;
      const x = index % width;
      const y = (index - x) / width;
      const visit = (nx, ny) => {
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) return;
        const next = ny * width + nx;
        if (diffMask[next] && !seen[next]) {
          seen[next] = 1;
          stack.push(next);
        }
      };
      visit(x - 1, y);
      visit(x + 1, y);
      visit(x, y - 1);
      visit(x, y + 1);
    }
    areaPixels += size;
    if (size > largest) largest = size;
  }
  return { largest, blobCount, areaPixels };
}

export function computeBlobMask(actualData, expectedData, edge, blobDelta = OFFICIAL_GATE_THRESHOLDS.blobDelta) {
  const diffMask = new Uint8Array(edge.length);
  for (let i = 0; i < diffMask.length; i += 1) {
    if (edge[i]) continue;
    const at = i * 4;
    const delta = Math.max(
      Math.abs(actualData[at] - expectedData[at]),
      Math.abs(actualData[at + 1] - expectedData[at + 1]),
      Math.abs(actualData[at + 2] - expectedData[at + 2]),
    );
    if (delta > blobDelta) diffMask[i] = 1;
  }
  return diffMask;
}

/**
 * Official vsChrome pixel metrics.
 * `pixelmatchFn` is injected so tests can pass pixelmatch from typora/node_modules without
 * requiring node_modules inside clean audit clones; pass null/omit to compute paint via
 * pixelmatch-compatible call when `pixelmatchFn` is supplied, otherwise throw.
 */
export function computeOfficialVsChrome(actualInput, expectedInput, pixelmatchFn, options = {}) {
  assertPngLike(actualInput, 'actual');
  assertPngLike(expectedInput, 'expected');
  const { width, height } = actualInput;
  if (expectedInput.width !== width || expectedInput.height !== height) {
    throw new Error(`vsChrome dimension mismatch: actual ${width}x${height} vs expected ${expectedInput.width}x${expectedInput.height}`);
  }
  if (typeof pixelmatchFn !== 'function') {
    throw new TypeError('computeOfficialVsChrome requires pixelmatch function');
  }
  const blobDelta = options.blobDelta === undefined ? OFFICIAL_GATE_THRESHOLDS.blobDelta : options.blobDelta;
  const textEnabled = options.text === true;
  const edge = buildReferenceEdgeMask(expectedInput, {
    gradientThreshold: options.edgeGradientThreshold === undefined
      ? OFFICIAL_GATE_THRESHOLDS.edgeGradientThreshold
      : options.edgeGradientThreshold,
  });

  // Raw reference metrics (before edge whitening) for transparent reporting.
  const raw = computeRawDeltaStats(actualInput.data, expectedInput.data, width, height);

  // Work on copies so caller's PNG buffers (and saved screenshots) are never mutated.
  const actualData = cloneData(actualInput.data);
  const expectedData = cloneData(expectedInput.data);
  whitenEdgePixels(actualData, expectedData, edge);

  const diff = options.diffPng || { width, height, data: new Uint8Array(width * height * 4) };
  const threshold = options.pixelmatchThreshold === undefined
    ? OFFICIAL_GATE_THRESHOLDS.pixelmatchThreshold
    : options.pixelmatchThreshold;
  const changed = pixelmatchFn(actualData, expectedData, diff.data, width, height, { threshold });
  const total = width * height;
  const paint = changed / total;

  const diffMask = computeBlobMask(actualData, expectedData, edge, blobDelta);
  const blobs = largestBlobSize(diffMask, width, height);

  // diffPixels per mission spec: non-whitened pixels with max RGB channel delta > 0.
  let diffPixels = 0;
  for (let i = 0; i < total; i += 1) {
    if (edge[i]) continue;
    const at = i * 4;
    if (actualData[at] !== expectedData[at] || actualData[at + 1] !== expectedData[at + 1] || actualData[at + 2] !== expectedData[at + 2]) {
      diffPixels += 1;
    }
  }

  // Reference-only raw maxDelta on non-edge pixels as well.
  let nonEdgeRawMaxDelta = 0;
  for (let i = 0; i < total; i += 1) {
    if (edge[i]) continue;
    const at = i * 4;
    const d = Math.max(
      Math.abs(actualInput.data[at] - expectedInput.data[at]),
      Math.abs(actualInput.data[at + 1] - expectedInput.data[at + 1]),
      Math.abs(actualInput.data[at + 2] - expectedInput.data[at + 2]),
    );
    if (d > nonEdgeRawMaxDelta) nonEdgeRawMaxDelta = d;
  }

  // Official render-golden.mjs:437-438 `!config.text` branch: non-text fixtures skip text checks.
  const inkApplicable = Boolean(textEnabled);
  const ink = inkApplicable && options.ink !== undefined ? options.ink : (inkApplicable ? 0 : null);
  const inkMass = inkApplicable && options.inkMass !== undefined ? options.inkMass : (inkApplicable ? 0 : null);
  const paintPass = paint <= (options.paintMax ?? OFFICIAL_GATE_THRESHOLDS.paintMax);
  const blobPass = blobs.largest <= (options.blobMax ?? OFFICIAL_GATE_THRESHOLDS.blobMax);
  const inkPass = !inkApplicable || ink <= (options.inkMax ?? OFFICIAL_GATE_THRESHOLDS.inkMax);
  const inkMassPass = !inkApplicable || inkMass <= (options.inkMassMax ?? OFFICIAL_GATE_THRESHOLDS.inkMassMax);
  const boxPass = options.maxBoxDelta === undefined || options.maxBoxDelta === null
    ? null
    : options.maxBoxDelta <= (options.boxMaxDelta ?? OFFICIAL_GATE_THRESHOLDS.boxMaxDelta);

  return {
    width,
    height,
    totalPixels: total,
    paint,
    changed,
    paintPercent: paint * 100,
    blob: blobs.largest,
    blobCount: blobs.blobCount,
    blobAreaPixels: blobs.areaPixels,
    blobDelta,
    edgePixels: edge.reduce((acc, v) => acc + v, 0),
    diffPixels,
    maxDelta: raw.maxDelta,
    nonEdgeMaxDelta: nonEdgeRawMaxDelta,
    rawDiffGt4Pixels: raw.diffGt4Pixels,
    rawDiffAnyPixels: raw.diffAnyPixels,
    ink: inkApplicable ? ink : 'notApplicable',
    inkMass: inkApplicable ? inkMass : 'notApplicable',
    inkValue: ink,
    inkMassValue: inkMass,
    textEnabled: inkApplicable,
    notApplicableReason: inkApplicable
      ? null
      : '本纯矢量夹具无文本节点，ink/inkMass 在官方 render-golden 中非文本夹具即为 null/notApplicable；若后续加文本必须按 TYPORA_TEXT=1 开测',
    maxBoxDelta: options.maxBoxDelta ?? null,
    passFlags: {
      paint: paintPass,
      blob: blobPass,
      ink: inkPass,
      inkMass: inkMassPass,
      box: boxPass,
      pixelsAndText: paintPass && blobPass && inkPass && inkMassPass,
    },
    pixelPass: paintPass && blobPass && inkPass && inkMassPass && (boxPass !== false),
    diffData: options.includeDiffData ? diff.data : undefined,
  };
}

export function computeRawDeltaStats(actualData, expectedData, width, height, options = {}) {
  const total = width * height;
  if (actualData.length !== total * 4 || expectedData.length !== total * 4) {
    throw new Error('computeRawDeltaStats: buffer size mismatch');
  }
  let diffAnyPixels = 0;
  let diffGt2Pixels = 0;
  let diffGt4Pixels = 0;
  let diffGt8Pixels = 0;
  let diffGt32Pixels = 0;
  let alphaDiffPixels = 0;
  let maxDelta = 0;
  let maxDeltaAlpha = 0;
  let sumDelta = 0;
  const limit = options.maxSamples === undefined ? 64 : options.maxSamples;
  const sampleLimit = Number.isFinite(limit) && limit >= 0 ? limit : 64;
  const maxDeltaSamples = [];
  const diffGt4Mask = new Uint8Array(total);

  for (let i = 0, p = 0; i < total; i += 1, p += 4) {
    const dr = Math.abs(actualData[p] - expectedData[p]);
    const dg = Math.abs(actualData[p + 1] - expectedData[p + 1]);
    const db = Math.abs(actualData[p + 2] - expectedData[p + 2]);
    const da = Math.abs(actualData[p + 3] - expectedData[p + 3]);
    const d = Math.max(dr, dg, db);
    if (da > 0) alphaDiffPixels += 1;
    if (d > 0 || da > 0) diffAnyPixels += 1;
    if (d > 2) diffGt2Pixels += 1;
    if (d > 4) {
      diffGt4Pixels += 1;
      diffGt4Mask[i] = 1;
    }
    if (d > 8) diffGt8Pixels += 1;
    if (d > 32) diffGt32Pixels += 1;
    if (d > maxDelta) maxDelta = d;
    if (da > maxDeltaAlpha) maxDeltaAlpha = da;
    sumDelta += d;
    if (sampleLimit > 0 && d > 4) {
      const minIn = maxDeltaSamples.length < sampleLimit
        ? -1
        : maxDeltaSamples.reduce((m, item) => Math.min(m, item.delta), Infinity);
      if (maxDeltaSamples.length < sampleLimit || d > minIn) {
        const x = i % width;
        const y = (i - x) / width;
        maxDeltaSamples.push({
          x,
          y,
          delta: d,
          actual: [actualData[p], actualData[p + 1], actualData[p + 2], actualData[p + 3]],
          expected: [expectedData[p], expectedData[p + 1], expectedData[p + 2], expectedData[p + 3]],
          diff: [actualData[p] - expectedData[p], actualData[p + 1] - expectedData[p + 1], actualData[p + 2] - expectedData[p + 2]],
        });
        if (maxDeltaSamples.length > sampleLimit) {
          let worstIdx = 0;
          for (let j = 1; j < maxDeltaSamples.length; j += 1) {
            if (maxDeltaSamples[j].delta < maxDeltaSamples[worstIdx].delta) worstIdx = j;
          }
          maxDeltaSamples.splice(worstIdx, 1);
        }
      }
    }
  }
  maxDeltaSamples.sort((a, b) => b.delta - a.delta || a.y - b.y || a.x - b.x);
  return {
    width,
    height,
    totalPixels: total,
    diffAnyPixels,
    diffGt2Pixels,
    diffGt4Pixels,
    diffGt8Pixels,
    diffGt32Pixels,
    alphaDiffPixels,
    maxDelta,
    maxDeltaAlpha,
    meanMaxChannelDelta: total > 0 ? sumDelta / total : 0,
    paintDiffRatioGt4: diffGt4Pixels / total,
    paintDiffRatioAny: diffAnyPixels / total,
    deltaGt4Pass: diffGt4Pixels === IR_VS_OLD_THRESHOLDS.deltaGt4Max,
    maxDeltaPass: maxDelta <= IR_VS_OLD_THRESHOLDS.maxDeltaMax,
    pass: diffGt4Pixels === IR_VS_OLD_THRESHOLDS.deltaGt4Max && maxDelta <= IR_VS_OLD_THRESHOLDS.maxDeltaMax,
    topDiffSamples: maxDeltaSamples.slice(0, Math.min(sampleLimit, maxDeltaSamples.length)),
  };
}

export function computeIrVsOld(actualInput, expectedInput, options = {}) {
  assertPngLike(actualInput, 'ir');
  assertPngLike(expectedInput, 'old');
  if (actualInput.width !== expectedInput.width || actualInput.height !== expectedInput.height) {
    throw new Error(`irVsOld dimension mismatch: ${actualInput.width}x${actualInput.height} vs ${expectedInput.width}x${expectedInput.height}`);
  }
  const stats = computeRawDeltaStats(actualInput.data, expectedInput.data, actualInput.width, actualInput.height, options);
  const blobs = largestBlobSize((() => {
    const mask = new Uint8Array(actualInput.width * actualInput.height);
    for (let i = 0, p = 0; i < mask.length; i += 1, p += 4) {
      const d = Math.max(
        Math.abs(actualInput.data[p] - expectedInput.data[p]),
        Math.abs(actualInput.data[p + 1] - expectedInput.data[p + 1]),
        Math.abs(actualInput.data[p + 2] - expectedInput.data[p + 2]),
      );
      if (d > 4) mask[i] = 1;
    }
    return mask;
  })(), actualInput.width, actualInput.height);
  return {
    ...stats,
    diffPixels: stats.diffAnyPixels,
    blobs: { count: blobs.blobCount, maxBlobPixels: blobs.largest, areaPixels: blobs.areaPixels },
  };
}

export function buildDiffHighlightPng(actualInput, expectedInput, options = {}) {
  assertPngLike(actualInput, 'actual');
  assertPngLike(expectedInput, 'expected');
  const width = actualInput.width;
  const height = actualInput.height;
  const data = new Uint8Array(width * height * 4);
  const deltaThreshold = options.deltaThreshold === undefined ? 4 : options.deltaThreshold;
  const baseAlpha = options.baseAlpha === undefined ? 0.25 : options.baseAlpha;
  for (let i = 0, p = 0; i < width * height; i += 1, p += 4) {
    const d = Math.max(
      Math.abs(actualInput.data[p] - expectedInput.data[p]),
      Math.abs(actualInput.data[p + 1] - expectedInput.data[p + 1]),
      Math.abs(actualInput.data[p + 2] - expectedInput.data[p + 2]),
    );
    if (d > deltaThreshold) {
      data[p] = 255;
      data[p + 1] = Math.max(0, 64 - d);
      data[p + 2] = 0;
      data[p + 3] = 255;
    } else {
      const lum = Math.round((actualInput.data[p] + actualInput.data[p + 1] + actualInput.data[p + 2]) / 3);
      const blended = Math.round(lum * (1 - baseAlpha) + 255 * baseAlpha);
      data[p] = blended;
      data[p + 1] = blended;
      data[p + 2] = blended;
      data[p + 3] = 255;
    }
  }
  return { width, height, data };
}

function boxValues(box) {
  return [box.x, box.y, box.width, box.height];
}

/**
 * Compare two box records { id, x, y, width, height } matched strictly by id (never zip by index).
 */
export function compareBoxes(referenceBoxes, candidateBoxes, options = {}) {
  const tolerance = options.tolerance === undefined ? OFFICIAL_GATE_THRESHOLDS.boxMaxDelta : options.tolerance;
  const refList = Array.isArray(referenceBoxes) ? referenceBoxes : [];
  const candList = Array.isArray(candidateBoxes) ? candidateBoxes : [];
  const refMap = new Map();
  for (const box of refList) {
    if (!box || typeof box.id !== 'string' || !box.id) throw new TypeError('reference box requires non-empty string id');
    refMap.set(box.id, box);
  }
  const candMap = new Map();
  for (const box of candList) {
    if (!box || typeof box.id !== 'string' || !box.id) throw new TypeError('candidate box requires non-empty string id');
    candMap.set(box.id, box);
  }
  const compared = [];
  const onlyReference = [];
  const onlyAdapted = [];
  let maxBoxDelta = 0;
  let maxBoxDeltaAt = null;
  let rectDiffCount = 0;

  for (const [id, ref] of refMap) {
    const cand = candMap.get(id);
    if (!cand) {
      onlyReference.push(id);
      continue;
    }
    const rv = boxValues(ref);
    const cv = boxValues(cand);
    const deltas = [0, 1, 2, 3].map((i) => Math.abs(rv[i] - cv[i]));
    const localMax = Math.max(...deltas);
    if (localMax > maxBoxDelta) {
      maxBoxDelta = localMax;
      maxBoxDeltaAt = id;
    }
    const differs = localMax > tolerance;
    if (differs) rectDiffCount += 1;
    compared.push({ id, reference: rv, candidate: cv, deltas, maxDelta: localMax, differs });
  }
  for (const id of candMap.keys()) {
    if (!refMap.has(id)) onlyAdapted.push(id);
  }
  onlyReference.sort();
  onlyAdapted.sort();
  const pass = maxBoxDelta <= tolerance
    && rectDiffCount === 0
    && onlyReference.length === 0
    && onlyAdapted.length === 0;
  return {
    comparedCount: compared.length,
    referenceCount: refMap.size,
    candidateCount: candMap.size,
    onlyReference,
    onlyAdapted,
    maxBoxDelta,
    maxBoxDeltaAt,
    rectDiffCount,
    tolerance,
    pass,
    details: compared,
  };
}

export function evaluateIrVsOldPass(stats) {
  return Boolean(stats && stats.diffGt4Pixels === 0 && stats.maxDelta <= 2);
}

export function evaluateVsChromePass(metrics) {
  if (!metrics) return false;
  return metrics.paint <= OFFICIAL_GATE_THRESHOLDS.paintMax
    && metrics.blob <= OFFICIAL_GATE_THRESHOLDS.blobMax
    && (metrics.maxBoxDelta === null || metrics.maxBoxDelta === undefined || metrics.maxBoxDelta <= OFFICIAL_GATE_THRESHOLDS.boxMaxDelta)
    && (metrics.textEnabled ? (metrics.inkValue <= OFFICIAL_GATE_THRESHOLDS.inkMax && metrics.inkMassValue <= OFFICIAL_GATE_THRESHOLDS.inkMassMax) : true);
}

export function computeM21LegacyRawMetrics(candidateInput, referenceInput, pixelmatchFn, options = {}) {
  assertPngLike(candidateInput, 'candidate');
  assertPngLike(referenceInput, 'reference');
  const { width, height } = candidateInput;
  if (referenceInput.width !== width || referenceInput.height !== height) {
    throw new Error('computeM21LegacyRawMetrics dimension mismatch');
  }
  const threshold = options.pixelmatchThreshold === undefined ? 0.1 : options.pixelmatchThreshold;
  let diffAny = 0;
  let diffGt4 = 0;
  let diffGt8 = 0;
  let maxDelta = 0;
  let sumDelta = 0;
  const total = width * height;
  const maskGt4 = new Uint8Array(total);
  for (let i = 0, p = 0; i < total; i += 1, p += 4) {
    const d = Math.max(
      Math.abs(candidateInput.data[p] - referenceInput.data[p]),
      Math.abs(candidateInput.data[p + 1] - referenceInput.data[p + 1]),
      Math.abs(candidateInput.data[p + 2] - referenceInput.data[p + 2]),
    );
    if (d > 0) diffAny += 1;
    if (d > 4) { diffGt4 += 1; maskGt4[i] = 1; }
    if (d > 8) diffGt8 += 1;
    if (d > maxDelta) maxDelta = d;
    sumDelta += d;
  }
  const blobs = largestBlobSize(maskGt4, width, height);
  const pmOut = new Uint8Array(candidateInput.data.length);
  const pixelmatchCount = typeof pixelmatchFn === 'function'
    ? pixelmatchFn(candidateInput.data, referenceInput.data, pmOut, width, height, { threshold, includeAA: true, alpha: 0.5, aaColor: [255, 255, 0], diffColor: [255, 0, 0] })
    : null;
  return {
    width,
    height,
    totalPixels: total,
    diffAnyPixels: diffAny,
    diffGt4Pixels: diffGt4,
    diffGt8Pixels: diffGt8,
    diffGt4Ratio: diffGt4 / total,
    diffAnyRatio: diffAny / total,
    maxDelta,
    meanMaxChannelDelta: sumDelta / total,
    blobs: { count: blobs.blobCount, maxBlobPixels: blobs.largest, areaPixels: blobs.areaPixels },
    pixelmatchThreshold: threshold,
    pixelmatchIncludeAA: true,
    pixelmatchCount,
  };
}

export function attributeDiffByRegions(candidateInput, referenceInput, regions, options = {}) {
  assertPngLike(candidateInput, 'candidate');
  assertPngLike(referenceInput, 'reference');
  const { width, height } = candidateInput;
  const cssScale = options.cssScale || 1;
  const deltaThreshold = options.deltaThreshold === undefined ? 4 : options.deltaThreshold;
  const maxCoords = options.maxCoords === undefined ? 200 : options.maxCoords;
  const summary = {};
  for (const [name, r] of Object.entries(regions || {})) {
    summary[name] = { cssRect: [r.x0, r.y0, r.x1, r.y1], diffPixels: 0, diffGt4Pixels: 0, maxDelta: 0, sampleCoords: [] };
  }
  const outside = { name: 'outsideRegions', diffPixels: 0, diffGt4Pixels: 0, maxDelta: 0, sampleCoords: [] };
  summary.outsideRegions = outside;
  const allDiffCoords = [];
  let totalDiffPixels = 0;

  for (let y = 0; y < height; y += 1) {
    const yCss = (y + 0.5) / cssScale;
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const d = Math.max(
        Math.abs(candidateInput.data[i] - referenceInput.data[i]),
        Math.abs(candidateInput.data[i + 1] - referenceInput.data[i + 1]),
        Math.abs(candidateInput.data[i + 2] - referenceInput.data[i + 2]),
      );
      if (d === 0) continue;
      totalDiffPixels += 1;
      const xCss = (x + 0.5) / cssScale;
      let target = outside;
      for (const [name, r] of Object.entries(regions || {})) {
        if (xCss >= r.x0 && xCss < r.x1 && yCss >= r.y0 && yCss < r.y1) {
          target = summary[name];
          break;
        }
      }
      target.diffPixels += 1;
      if (d > 4) target.diffGt4Pixels += 1;
      if (d > target.maxDelta) target.maxDelta = d;
      if (target.sampleCoords.length < Math.min(20, maxCoords)) {
        target.sampleCoords.push({ px: [x, y], css: [Number(xCss.toFixed(2)), Number(yCss.toFixed(2))], delta: d });
      }
      if (allDiffCoords.length < maxCoords) {
        allDiffCoords.push({ px: [x, y], css: [Number(xCss.toFixed(2)), Number(yCss.toFixed(2))], delta: d });
      }
    }
  }
  return {
    deltaThreshold,
    cssScale,
    totalDiffPixels,
    regions: summary,
    truncatedCoordinateList: allDiffCoords,
    coordinatesTruncated: totalDiffPixels > maxCoords,
  };
}
