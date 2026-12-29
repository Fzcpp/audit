/**
 * Deterministic JSON + self-contained HTML reports for the AIR visual-diff tool.
 *
 * JSON schema `air-visual-diff/1` (`buildVisualDiffReport`): pure function of
 * its inputs — no timestamps, no random values, no absolute host paths beyond
 * the caller-supplied labels. `windowValid` and `perfClaim` are always `false`
 * (functional pixel comparison only, never a performance window). Identical inputs always stringify identically
 * via `stableStringify` (sorted keys), which the tests pin byte-for-byte.
 *
 * The HTML report (`buildVisualDiffHtmlReport`) is fully self-contained:
 * original / AIR / diff-overlay PNGs are embedded as base64 `data:` URIs,
 * plus the top diff regions as a table and a hotspot tile grid rendered with
 * inline CSS (`<div>` tiles, no external assets, no scripts).
 *
 * Additive M888 gallery artifacts: when both images are present the report
 * also carries `images.triptych` (original | AIR | amplified diff x4) and
 * `images.hotspotSheet` (top-N hotspot tile crops) digests plus their
 * relative output `path`s under `artifacts`, so JSON consumers can locate
 * `triptych.png` / `hotspots.png` next to `report.json` without absolute
 * host paths. Callers may supply precomputed `triptychBytes` /
 * `hotspotSheetBytes` (compare does); when the fields are absent entirely
 * they are rebuilt from the images + diff (or recorded absent when the
 * sheet has no hotspot tiles).
 */

import { createHash } from 'node:crypto';
import {
  encodeImagePng,
  buildDiffOverlayImage,
  buildTriptychImage,
  buildHotspotContactSheetImage,
  DEFAULT_DIFF_AMPLIFY,
  DEFAULT_HOTSPOT_SHEET_TILES,
  countHotspotTiles,
} from './diff.mjs';
import { evaluatePixelGate } from '../air-gate/png-diff.mjs';

export const VISUAL_DIFF_SCHEMA = 'air-visual-diff/1';
export const REPORT_SCHEMA_VERSION = 1;

/**
 * Threshold keys mirror the air-gate sample-gate pixel gate
 * (`DEFAULT_SAMPLE_GATE_THRESHOLDS` in `../air-gate/sample-gate.mjs`) so a
 * visual-diff report verdict reuses the same gate numbers with zero
 * relaxation. Thresholds are opt-in: when the caller supplies none,
 * `thresholds`/`thresholdVerdict` stay `null` and `pass` is unchanged.
 */
/** Default output file names for the additive M888 gallery artifacts. */
export const TRIPTYCH_DEFAULT_FILE = 'triptych.png';
export const HOTSPOT_SHEET_DEFAULT_FILE = 'hotspots.png';

export const VISUAL_DIFF_THRESHOLD_KEYS = Object.freeze([
  'maxDiffPixels', 'maxDiffRatio', 'maxChannelDiff', 'maxInkMass', 'maxHotspotTiles', 'tolerance',
]);
const VISUAL_DIFF_PIXEL_THRESHOLD_KEYS = Object.freeze(['maxDiffPixels', 'maxDiffRatio', 'maxChannelDiff', 'maxInkMass']);
export const DEFAULT_VISUAL_DIFF_THRESHOLDS = Object.freeze({
  maxDiffPixels: 0,
  maxDiffRatio: 0,
  maxChannelDiff: 0,
  maxInkMass: 0,
  maxHotspotTiles: 0,
  tolerance: 0,
});

function isObjectLike(v) {
  return v !== null && typeof v === 'object';
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function stableSortObject(value) {
  if (Array.isArray(value)) return value.map(stableSortObject);
  if (isObjectLike(value) && !Array.isArray(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = stableSortObject(value[key]);
    return out;
  }
  return value;
}

/** Deterministic JSON: keys sorted recursively, 2-space indent, no trailing newline. */
export function stableStringify(value) {
  return JSON.stringify(stableSortObject(value), null, 2);
}

function toByteArray(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

function byteSummary(bytes) {
  if (!bytes) return { present: false, byteLength: 0, sha256: null };
  return { present: bytes.byteLength > 0, byteLength: bytes.byteLength, sha256: sha256Hex(bytes) };
}

/**
 * Sanitize a caller-supplied additive artifact file name to a bare relative
 * file name (never an absolute host path): directory separators collapse to
 * the final segment, and empty/dot segments fall back to `fallback`.
 */
function sanitizeArtifactFileName(raw, fallback) {
  if (typeof raw !== 'string' || raw.trim() === '') return fallback;
  const trimmed = raw.trim().replace(/\\/g, '/');
  const base = trimmed.split('/').filter((seg) => seg && seg !== '.' && seg !== '..').pop();
  return base || fallback;
}

function artifactGallerySummary(src, diff, originalImage, airImage, reasons) {
  const galleryOpts = isObjectLike(src.gallery) ? src.gallery : {};
  const amplify = typeof galleryOpts.amplify === 'number' && Number.isFinite(galleryOpts.amplify) && galleryOpts.amplify > 0
    ? galleryOpts.amplify
    : DEFAULT_DIFF_AMPLIFY;
  const sheetLimit = Number.isInteger(galleryOpts.hotspotTiles) && galleryOpts.hotspotTiles >= 0
    ? galleryOpts.hotspotTiles
    : DEFAULT_HOTSPOT_SHEET_TILES;
  const triptychFile = sanitizeArtifactFileName(src.triptychFile, TRIPTYCH_DEFAULT_FILE);
  const hotspotSheetFile = sanitizeArtifactFileName(src.hotspotSheetFile, HOTSPOT_SHEET_DEFAULT_FILE);
  const tolerance = diff ? diff.tolerance : 0;
  const absent = () => byteSummary(null);

  let triptychSummary = absent();
  let hotspotSheetSummary = absent();
  if (!originalImage || !airImage) {
    return {
      triptych: triptychSummary,
      hotspotSheet: hotspotSheetSummary,
      artifacts: { triptych: null, hotspotSheet: null, triptychFile, hotspotSheetFile },
      amplify,
      hotspotSheetTiles: 0,
      hotspotSheetLimit: sheetLimit,
    };
  }

  // Triptych: caller bytes win; otherwise rebuild from the images (so a
  // pure `buildVisualDiffReport` consumer still gets a true digest).
  const suppliedTriptych = toByteArray(src.triptychBytes);
  if (suppliedTriptych && suppliedTriptych.byteLength > 0) {
    triptychSummary = byteSummary(suppliedTriptych);
  } else if (src.triptychBytes !== undefined && !suppliedTriptych) {
    triptychSummary = absent();
  } else {
    try {
      triptychSummary = byteSummary(encodeImagePng(buildTriptychImage(originalImage, airImage, { tolerance, amplify })));
    } catch (err) {
      reasons.push(`triptych build failed: ${err && err.message ? err.message : String(err)}`);
      triptychSummary = absent();
    }
  }

  // Hotspot sheet: caller bytes win; otherwise rebuild from the images +
  // diff (absent when there are no hotspot tiles). `null` supplied bytes
  // (compare could not build a sheet) stay absent without a rebuild.
  const suppliedSheet = toByteArray(src.hotspotSheetBytes);
  let sheetTiles = 0;
  if (suppliedSheet && suppliedSheet.byteLength > 0) {
    hotspotSheetSummary = byteSummary(suppliedSheet);
    const count = diff && Array.isArray(diff.topRegions) ? Math.min(diff.topRegions.length, sheetLimit) : 0;
    sheetTiles = count;
  } else if (src.hotspotSheetBytes !== undefined) {
    hotspotSheetSummary = absent();
    sheetTiles = 0;
  } else {
    try {
      const sheet = buildHotspotContactSheetImage(originalImage, airImage, {
        tolerance,
        amplify,
        limit: sheetLimit,
        diff: diff || undefined,
      });
      if (sheet) {
        hotspotSheetSummary = byteSummary(encodeImagePng(sheet));
        sheetTiles = Array.isArray(sheet.tiles) ? sheet.tiles.length : 0;
      }
    } catch (err) {
      reasons.push(`hotspot sheet build failed: ${err && err.message ? err.message : String(err)}`);
      hotspotSheetSummary = absent();
    }
  }

  return {
    triptych: triptychSummary,
    hotspotSheet: hotspotSheetSummary,
    artifacts: {
      triptych: triptychSummary.present ? triptychFile : null,
      hotspotSheet: hotspotSheetSummary.present ? hotspotSheetFile : null,
      triptychFile,
      hotspotSheetFile,
    },
    amplify,
    hotspotSheetTiles: sheetTiles,
    hotspotSheetLimit: sheetLimit,
  };
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a';
  return String(value);
}

function formatRatio(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a';
  return value.toFixed(6);
}

function isPlainObjectLike(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function numOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Resolve caller thresholds against `DEFAULT_VISUAL_DIFF_THRESHOLDS`.
 * Returns `{ thresholds, problems }`: `thresholds` is `null` when the caller
 * supplied nothing (opt-in ladder disabled, fully backward compatible);
 * otherwise every known key is filled from defaults and unknown/invalid
 * values land in `problems` (fail-closed, echoed thresholds sanitized to
 * finite numbers or `null` so the report always serializes).
 */
export function resolveVisualDiffThresholds(raw) {
  if (raw === undefined || raw === null) return { thresholds: null, problems: [] };
  if (!isPlainObjectLike(raw)) {
    return { thresholds: null, problems: [`thresholds must be a plain object, got ${typeof raw}`] };
  }
  const problems = [];
  const merged = { ...DEFAULT_VISUAL_DIFF_THRESHOLDS };
  for (const key of Object.keys(raw)) {
    if (!VISUAL_DIFF_THRESHOLD_KEYS.includes(key)) {
      problems.push(`unknown threshold key: ${key}`);
      continue;
    }
    if (raw[key] !== undefined) merged[key] = raw[key];
  }
  for (const key of VISUAL_DIFF_PIXEL_THRESHOLD_KEYS) {
    const value = merged[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      problems.push(`threshold ${key} must be a finite number >= 0, got ${String(value)}`);
    }
  }
  if (!Number.isInteger(merged.maxHotspotTiles) || merged.maxHotspotTiles < 0) {
    problems.push(`threshold maxHotspotTiles must be an integer >= 0, got ${String(merged.maxHotspotTiles)}`);
  }
  const tolerance = merged.tolerance;
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0 || tolerance > 255) {
    problems.push(`threshold tolerance must be a finite number in [0, 255], got ${String(tolerance)}`);
  }
  const thresholds = {};
  for (const key of VISUAL_DIFF_THRESHOLD_KEYS) {
    const value = merged[key];
    thresholds[key] = typeof value === 'number' && Number.isFinite(value) ? value : null;
  }
  return { thresholds, problems };
}

/**
 * Evaluate the threshold ladder against one diff (or diff-like stats).
 * Returns `null` when no thresholds were resolved; otherwise
 * `{ pass, reasons, thresholds, hotspotTiles, maxHotspotTiles }` where
 * `pass` is false on any pixel-gate breach, hotspot overflow, tolerance
 * mismatch, or unusable stats. Pixel checks reuse air-gate
 * `evaluatePixelGate` so gate numbers match the sample gate exactly.
 */
export function evaluateVisualDiffThresholds(diff, thresholds, hotspotTilesOverride) {
  if (thresholds === undefined || thresholds === null) return null;
  const resolved = resolveVisualDiffThresholds(thresholds);
  const reasons = [...resolved.problems];
  const effective = resolved.thresholds || { ...DEFAULT_VISUAL_DIFF_THRESHOLDS };
  const source = isObjectLike(diff) ? diff : {};
  const diffTolerance = numOrNull(source.tolerance);
  if (diffTolerance !== null && typeof effective.tolerance === 'number' && diffTolerance !== effective.tolerance) {
    reasons.push(`visualDiff.tolerance ${diffTolerance} disagrees with threshold tolerance ${effective.tolerance} (fail-closed)`);
  }
  // Tile/hotspot integrity (M48): when tiles are supplied, hotspotTilesOverride
  // (or derived count) must agree with the tile array and per-tile diffPixels
  // must sum to overall diffPixels (fail-closed on forged summaries).
  let hotspotTiles = 0;
  if (source.tiles !== undefined) {
    if (!Array.isArray(source.tiles)) {
      reasons.push('visualDiff.tiles must be an array when present (fail-closed)');
    } else {
      let tileSum = 0;
      let badTile = false;
      for (let i = 0; i < source.tiles.length; i++) {
        const t = source.tiles[i];
        if (!isPlainObjectLike(t) || typeof t.diffPixels !== 'number' || !Number.isInteger(t.diffPixels) || t.diffPixels < 0) {
          reasons.push(`visualDiff.tiles[${i}].diffPixels must be a non-negative integer (fail-closed)`);
          badTile = true;
          continue;
        }
        tileSum += t.diffPixels;
      }
      hotspotTiles = countHotspotTiles(source);
      if (!badTile && typeof source.diffPixels === 'number' && Number.isInteger(source.diffPixels)
        && tileSum !== source.diffPixels) {
        reasons.push(`visualDiff.tiles diffPixels sum ${tileSum} disagrees with diffPixels ${source.diffPixels} (fail-closed)`);
      }
      if (hotspotTilesOverride !== undefined && hotspotTilesOverride !== null
        && hotspotTilesOverride !== hotspotTiles) {
        reasons.push(`hotspotTilesOverride ${hotspotTilesOverride} disagrees with tiles hotspot count ${hotspotTiles} (fail-closed)`);
      }
    }
  } else {
    hotspotTiles = typeof hotspotTilesOverride === 'number' && Number.isInteger(hotspotTilesOverride) && hotspotTilesOverride >= 0
      ? hotspotTilesOverride
      : countHotspotTiles(source);
  }

  const gateStats = {
    totalPixels: numOrNull(source.countedPixels) ?? numOrNull(source.totalPixels),
    diffPixels: numOrNull(source.diffPixels),
    diffRatio: numOrNull(source.diffRatio),
    maxChannelDiff: numOrNull(source.maxChannelDiff),
    inkMass: numOrNull(source.inkMass),
    meanAbsDiff: numOrNull(source.meanAbsDiff),
    // M27: carry the diff's tolerance so the pixel gate can bound
    // legitimate sub-tolerance residue instead of rejecting it (or,
    // with tolerance 0, forged magnitudes beside diffPixels 0). A
    // diff/threshold disagreement already failed closed above.
    tolerance: diffTolerance
      ?? (typeof effective.tolerance === 'number' && Number.isFinite(effective.tolerance) ? effective.tolerance : 0),
  };
  const statsUsable = Object.values(gateStats).every((v) => v !== null);
  if (!statsUsable) {
    reasons.push('pixel gate: missing diff stats (fail-closed)');
  } else {
    const pixelThresholds = {};
    for (const key of VISUAL_DIFF_PIXEL_THRESHOLD_KEYS) pixelThresholds[key] = effective[key];
    const verdict = evaluatePixelGate(gateStats, pixelThresholds);
    for (const reason of verdict.reasons) reasons.push(`pixel gate: ${reason}`);
  }
  if (Number.isInteger(effective.maxHotspotTiles) && hotspotTiles > effective.maxHotspotTiles) {
    reasons.push(`hotspot tiles ${hotspotTiles} exceeds maxHotspotTiles ${effective.maxHotspotTiles}`);
  }
  return {
    pass: reasons.length === 0,
    reasons: [...new Set(reasons)],
    thresholds: { ...effective },
    hotspotTiles,
    maxHotspotTiles: typeof effective.maxHotspotTiles === 'number' && Number.isFinite(effective.maxHotspotTiles) ? effective.maxHotspotTiles : null,
  };
}

function escapeMarkdownCell(value) {
  return String(value).replaceAll('|', '\\|').replaceAll('\n', ' ').replaceAll('\r', ' ');
}

/**
 * Build the deterministic `air-visual-diff/1` report.
 *
 * `input`: `{ original, air, diff, originalBytes, airBytes, meta, extraReasons }`
 * where `original`/`air` are decoded images (or null), `originalBytes`/`airBytes`
 * are the PNG byte inputs (any view/ArrayBuffer; omitted when images are used),
 * `diff` is the `computeVisualDiff` result, `meta` carries caller labels:
 * `{ gameId, viewport, requestedViewport, label, notes, capture }`, and
 * `extraReasons` folds compare-level failure reasons into `reasons`.
 * `viewport` records the actual pixel dimensions of the diffed images (with
 * `dpr` when known); `requestedViewport` records the requested capture
 * viewport (`null` in offline mode) so a default/requested viewport is never
 * reported as if it were the image size. Missing pieces are recorded as `null`
 * summaries and grow `reasons`; the report never invents numbers.
 */
export function buildVisualDiffReport(input = {}) {
  const src = isObjectLike(input) ? input : {};
  const meta = isObjectLike(src.meta) ? src.meta : {};
  const diff = isObjectLike(src.diff) ? src.diff : null;
  const reasons = [];

  const originalBytes = toByteArray(src.originalBytes);
  const airBytes = toByteArray(src.airBytes);
  const originalImage = isObjectLike(src.original) ? src.original : null;
  const airImage = isObjectLike(src.air) ? src.air : null;

  if (!diff) reasons.push('diff result missing (fail-closed)');
  if (!originalImage && !originalBytes) reasons.push('original image missing (fail-closed)');
  if (!airImage && !airBytes) reasons.push('air image missing (fail-closed)');
  const extraReasons = Array.isArray(src.extraReasons) ? src.extraReasons : [];
  for (const reason of extraReasons) {
    if (typeof reason === 'string' && reason.length > 0 && !reasons.includes(reason)) reasons.push(reason);
  }

  const metaViewport = isObjectLike(meta.viewport) ? meta.viewport : null;
  let actualWidth = null;
  let actualHeight = null;
  if (diff && typeof diff.width === 'number' && typeof diff.height === 'number') {
    actualWidth = diff.width;
    actualHeight = diff.height;
  } else if (originalImage || airImage) {
    const img = originalImage || airImage;
    actualWidth = typeof img.width === 'number' ? img.width : null;
    actualHeight = typeof img.height === 'number' ? img.height : null;
  }
  const viewport = {
    width: actualWidth !== null ? actualWidth : (metaViewport && typeof metaViewport.width === 'number' ? metaViewport.width : null),
    height: actualHeight !== null ? actualHeight : (metaViewport && typeof metaViewport.height === 'number' ? metaViewport.height : null),
    dpr: metaViewport && typeof metaViewport.dpr === 'number' ? metaViewport.dpr : null,
  };
  const requestedViewport = isObjectLike(meta.requestedViewport)
    ? {
      width: typeof meta.requestedViewport.width === 'number' ? meta.requestedViewport.width : null,
      height: typeof meta.requestedViewport.height === 'number' ? meta.requestedViewport.height : null,
      dpr: typeof meta.requestedViewport.dpr === 'number' ? meta.requestedViewport.dpr : null,
    }
    : null;

  let overlaySummary = { present: false, byteLength: 0, sha256: null };
  if (originalImage && airImage) {
    try {
      const overlay = buildDiffOverlayImage(originalImage, airImage, {
        tolerance: diff ? diff.tolerance : 0,
        maskRegions: diff && diff.mask ? diff.mask.regions : [],
      });
      overlaySummary = byteSummary(encodeImagePng(overlay));
    } catch (err) {
      reasons.push(`diff overlay build failed: ${err && err.message ? err.message : String(err)}`);
    }
  }

  const gallery = artifactGallerySummary(src, diff, originalImage, airImage, reasons);

  const hotspotTiles = diff ? countHotspotTiles(diff) : 0;
  const resolvedThresholds = resolveVisualDiffThresholds(
    src.thresholds !== undefined ? src.thresholds : (isObjectLike(src.diff) ? src.diff.thresholds : undefined),
  );
  let thresholdVerdict = null;
  if (resolvedThresholds.thresholds) {
    thresholdVerdict = evaluateVisualDiffThresholds(diff, resolvedThresholds.thresholds, hotspotTiles);
    for (const problem of resolvedThresholds.problems) {
      if (!reasons.includes(problem)) reasons.push(problem);
    }
    if (thresholdVerdict) {
      for (const reason of thresholdVerdict.reasons) {
        if (!reasons.includes(reason)) reasons.push(reason);
      }
    }
  } else {
    for (const problem of resolvedThresholds.problems) {
      if (!reasons.includes(problem)) reasons.push(problem);
    }
  }

  const summary = diff
    ? {
      width: diff.width,
      height: diff.height,
      totalPixels: diff.totalPixels,
      countedPixels: diff.countedPixels,
      diffPixels: diff.diffPixels,
      diffRatio: diff.diffRatio,
      maxChannelDiff: diff.maxChannelDiff,
      meanAbsDiff: diff.meanAbsDiff,
      inkMass: diff.inkMass,
      tolerance: diff.tolerance,
      tileSize: diff.tileSize,
      boundingBox: diff.diffBoundingBox,
      maskedPixels: diff.maskedPixels,
      maskedDiffPixels: diff.maskedDiffPixels,
      hotspotTiles,
      identical: diff.diffPixels === 0 && (diff.maskedDiffPixels ?? 0) === 0,
    }
    : null;

  return {
    schema: VISUAL_DIFF_SCHEMA,
    schemaVersion: REPORT_SCHEMA_VERSION,
    pass: reasons.length === 0,
    ok: reasons.length === 0,
    windowValid: false,
    perfClaim: false,
    gameId: typeof meta.gameId === 'string' && meta.gameId ? meta.gameId : null,
    label: typeof meta.label === 'string' && meta.label ? meta.label : null,
    viewport,
    requestedViewport,
    thresholds: resolvedThresholds.thresholds ? { ...resolvedThresholds.thresholds } : null,
    thresholdVerdict,
    images: {
      original: byteSummary(originalBytes) ,
      air: byteSummary(airBytes),
      overlay: overlaySummary,
      triptych: gallery.triptych,
      hotspotSheet: gallery.hotspotSheet,
    },
    artifacts: gallery.artifacts,
    gallery: {
      triptychAmplify: gallery.amplify,
      hotspotSheetTiles: gallery.hotspotSheetTiles,
      hotspotSheetLimit: gallery.hotspotSheetLimit,
    },
    summary,
    grid: diff ? diff.grid : null,
    topRegions: diff && Array.isArray(diff.topRegions) ? diff.topRegions.map((t) => ({ ...t })) : [],
    tiles: diff && Array.isArray(diff.tiles) ? diff.tiles.map((t) => ({ ...t })) : [],
    mask: diff && isObjectLike(diff.mask)
      ? {
        regions: Array.isArray(diff.mask.regions) ? diff.mask.regions.map((r) => ({ ...r, visible: { ...r.visible } })) : [],
        maskedPixels: diff.mask.maskedPixels ?? 0,
        maskedDiffPixels: diff.mask.maskedDiffPixels ?? 0,
        maskedMaxChannelDiff: diff.mask.maskedMaxChannelDiff ?? 0,
        maskedMeanAbsDiff: diff.mask.maskedMeanAbsDiff ?? 0,
        maskedInkMass: diff.mask.maskedInkMass ?? 0,
      }
      : {
        regions: [],
        maskedPixels: 0,
        maskedDiffPixels: 0,
        maskedMaxChannelDiff: 0,
        maskedMeanAbsDiff: 0,
        maskedInkMass: 0,
      },
    capture: isObjectLike(meta.capture) ? meta.capture : null,
    notes: typeof meta.notes === 'string' && meta.notes ? meta.notes : null,
    reasons,
  };
}

/**
 * Build the self-contained HTML report. Embeds original, AIR and diff-overlay
 * PNGs (base64 data URIs), a summary table, the top-regions table and a
 * hotspot tile grid. `input`: same shape as `buildVisualDiffReport` plus
 * `overlayBytes` (precomputed overlay PNG, wins over recomputation) — when
 * neither overlay bytes nor both images are available the overlay panel
 * records `overlay unavailable` instead of fabricating pixels.
 */
export function buildVisualDiffHtmlReport(input = {}) {
  const src = isObjectLike(input) ? input : {};
  const report = buildVisualDiffReport(src);
  const diff = isObjectLike(src.diff) ? src.diff : null;

  const dataUri = (bytes) => {
    const arr = toByteArray(bytes);
    if (!arr || arr.byteLength === 0) return null;
    return `data:image/png;base64,${Buffer.from(arr).toString('base64')}`;
  };

  let originalUri = dataUri(src.originalBytes);
  let airUri = dataUri(src.airBytes);
  let overlayUri = dataUri(src.overlayBytes);
  let triptychUri = dataUri(src.triptychBytes);
  let hotspotSheetUri = dataUri(src.hotspotSheetBytes);

  if (!originalUri && isObjectLike(src.original)) {
    try { originalUri = dataUri(encodeImagePng(src.original)); } catch { originalUri = null; }
  }
  if (!airUri && isObjectLike(src.air)) {
    try { airUri = dataUri(encodeImagePng(src.air)); } catch { airUri = null; }
  }
  if (!overlayUri && isObjectLike(src.original) && isObjectLike(src.air)) {
    try {
      const overlay = buildDiffOverlayImage(src.original, src.air, {
        tolerance: diff ? diff.tolerance : 0,
        maskRegions: diff && diff.mask ? diff.mask.regions : [],
      });
      overlayUri = dataUri(encodeImagePng(overlay));
    } catch {
      overlayUri = null;
    }
  }
  const galleryOpts = isObjectLike(src.gallery) ? src.gallery : {};
  const galleryTolerance = diff ? diff.tolerance : 0;
  const galleryAmplify = typeof galleryOpts.amplify === 'number' && Number.isFinite(galleryOpts.amplify) && galleryOpts.amplify > 0
    ? galleryOpts.amplify
    : DEFAULT_DIFF_AMPLIFY;
  if (!triptychUri && src.triptychBytes === undefined && isObjectLike(src.original) && isObjectLike(src.air)) {
    try {
      triptychUri = dataUri(encodeImagePng(buildTriptychImage(src.original, src.air, { tolerance: galleryTolerance, amplify: galleryAmplify })));
    } catch {
      triptychUri = null;
    }
  }
  if (!hotspotSheetUri && src.hotspotSheetBytes === undefined && isObjectLike(src.original) && isObjectLike(src.air)) {
    try {
      const sheetLimit = Number.isInteger(galleryOpts.hotspotTiles) && galleryOpts.hotspotTiles >= 0
        ? galleryOpts.hotspotTiles
        : DEFAULT_HOTSPOT_SHEET_TILES;
      const sheet = buildHotspotContactSheetImage(src.original, src.air, {
        tolerance: galleryTolerance,
        amplify: galleryAmplify,
        limit: sheetLimit,
        diff: diff || undefined,
      });
      if (sheet) hotspotSheetUri = dataUri(encodeImagePng(sheet));
    } catch {
      hotspotSheetUri = null;
    }
  }

  const title = report.gameId ? `AIR visual diff — ${report.gameId}` : 'AIR visual diff';
  const summary = report.summary;
  const panel = (label, uri, metaLine) => {
    const img = uri
      ? `<img alt="${escapeHtml(label)}" src="${uri}">`
      : '<div class="missing">unavailable</div>';
    return `<section><h2>${escapeHtml(label)}</h2>${img}<p class="meta">${escapeHtml(metaLine)}</p></section>`;
  };
  const triptychDigest = report.images.triptych && report.images.triptych.sha256 ? report.images.triptych.sha256 : 'n/a';
  const triptychBytes = report.images.triptych ? report.images.triptych.byteLength : 0;
  const hotspotDigest = report.images.hotspotSheet && report.images.hotspotSheet.sha256 ? report.images.hotspotSheet.sha256 : 'n/a';
  const hotspotBytes = report.images.hotspotSheet ? report.images.hotspotSheet.byteLength : 0;
  const hotspotTilesShown = report.gallery && typeof report.gallery.hotspotSheetTiles === 'number' ? report.gallery.hotspotSheetTiles : 0;

  const summaryRows = summary
    ? [
      ['size', `${formatNumber(summary.width)}x${formatNumber(summary.height)}`],
      ['totalPixels', formatNumber(summary.totalPixels)],
      ['countedPixels', formatNumber(summary.countedPixels)],
      ['diffPixels', formatNumber(summary.diffPixels)],
      ['diffRatio', formatRatio(summary.diffRatio)],
      ['maxChannelDiff', formatNumber(summary.maxChannelDiff)],
      ['meanAbsDiff', formatRatio(summary.meanAbsDiff)],
      ['inkMass', formatRatio(summary.inkMass)],
      ['tolerance', formatNumber(summary.tolerance)],
      ['tileSize', formatNumber(summary.tileSize)],
      ['maskedPixels', formatNumber(summary.maskedPixels)],
      ['maskedDiffPixels', formatNumber(summary.maskedDiffPixels)],
      ['maskedMaxChannelDiff', formatNumber(report.mask.maskedMaxChannelDiff)],
      ...(typeof summary.hotspotTiles === 'number' ? [['hotspotTiles', formatNumber(summary.hotspotTiles)]] : []),
      ['identical', summary.identical ? 'yes' : 'no'],
    ]
    : [['summary', 'missing']];
  const summaryHtml = summaryRows.map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join('');

  const topRows = report.topRegions.length > 0
    ? report.topRegions.map((t) => [
      String(t.index), `${formatNumber(t.x)},${formatNumber(t.y)}`,
      `${formatNumber(t.width)}x${formatNumber(t.height)}`,
      formatNumber(t.diffPixels), formatRatio(t.diffRatio), formatNumber(t.maxChannelDiff),
    ].map((c) => `<td>${escapeHtml(c)}</td>`).join(''))
    : ['<td colspan="6">no differing tiles</td>'];
  const topHtml = topRows.map((r) => (r.startsWith('<td') ? `<tr>${r}</tr>` : `<tr>${r}</tr>`)).join('');

  const tiles = report.tiles;
  const maxDiff = tiles.reduce((max, t) => Math.max(max, t.diffRatio || 0), 0);
  const tileHtml = tiles.map((t) => {
    const ratio = typeof t.diffRatio === 'number' && Number.isFinite(t.diffRatio) ? t.diffRatio : 0;
    const heat = maxDiff > 0 ? Math.min(1, ratio / maxDiff) : 0;
    const bg = heat <= 0 ? '#1d2733' : `rgb(${Math.round(120 + heat * 135)},${Math.round(40 * (1 - heat) + 20)},30)`;
    const titleText = `tile ${t.index} (${t.column},${t.row}) diff ${t.diffPixels}/${t.totalPixels}`;
    return `<div class="tile" title="${escapeHtml(titleText)}" style="background:${bg}"></div>`;
  }).join('');
  const cols = report.grid && Number.isInteger(report.grid.columns) ? report.grid.columns : Math.max(1, tiles.length);

  const reasonsHtml = report.reasons.length > 0
    ? `<section><h2>Reasons</h2><ul>${report.reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul></section>`
    : '';

  const sizeLine = summary ? `${formatNumber(summary.width)}x${formatNumber(summary.height)}` : 'unknown size';
  const identityLine = summary
    ? (summary.identical
      ? 'pixel-identical (diffPixels=0)'
      : `pixels differ: diffPixels=${formatNumber(summary.diffPixels)} (${formatRatio(summary.diffRatio)})`)
    : 'pixel comparison unavailable';
  const thresholdLine = report.thresholdVerdict
    ? `threshold verdict: ${report.thresholdVerdict.pass ? 'pass' : 'fail'} (hotspotTiles ${formatNumber(report.thresholdVerdict.hotspotTiles)} / max ${formatNumber(report.thresholdVerdict.maxHotspotTiles)})`
    : (report.thresholds ? 'thresholds: present (no verdict)' : 'thresholds: not set (opt-in ladder disabled)');
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>',
    'body{font-family:system-ui,sans-serif;background:#0f141a;color:#e6edf3;margin:24px}',
    'h1{font-size:20px} h2{font-size:15px;margin:16px 0 8px}',
    '.panels{display:flex;gap:16px;flex-wrap:wrap} section{max-width:480px}',
    'img{max-width:480px;width:100%;border:1px solid #33404f;background:#fff}',
    '.missing{border:1px dashed #6b7a8d;padding:24px;text-align:center}',
    '.meta{color:#9fb0c3;font-size:12px;word-break:break-all}',
    'table{border-collapse:collapse;font-size:13px} th,td{border:1px solid #33404f;padding:4px 8px;text-align:left}',
    '.grid{display:grid;gap:2px;max-width:640px}',
    '.tile{aspect-ratio:1;border:1px solid #0f141a}',
    '</style>',
    '</head>',
    '<body>',
    `<h1>${escapeHtml(title)}</h1>`,
    `<p>schema ${escapeHtml(report.schema)} · comparison pass ${escapeHtml(String(report.pass))} · ${escapeHtml(identityLine)} · ${escapeHtml(sizeLine)} · ${escapeHtml(thresholdLine)} · windowValid=false · perfClaim=false</p>`,
    `<section><h2>Summary</h2><table>${summaryHtml}</table></section>`,
    '<div class="panels">',
    panel('Original', originalUri, `sha256 ${report.images.original.sha256 || 'n/a'} · ${formatNumber(report.images.original.byteLength)} B`),
    panel('AIR', airUri, `sha256 ${report.images.air.sha256 || 'n/a'} · ${formatNumber(report.images.air.byteLength)} B`),
    panel('Diff overlay', overlayUri, `sha256 ${report.images.overlay.sha256 || 'n/a'} · ${formatNumber(report.images.overlay.byteLength)} B`),
    '</div>',
    '<div class="panels">',
    panel('Triptych — original | AIR | diff x4', triptychUri, `sha256 ${triptychDigest} · ${formatNumber(triptychBytes)} B`),
    panel(hotspotTilesShown > 0 ? `Hotspot crops (top ${hotspotTilesShown})` : 'Hotspot crops', hotspotSheetUri, `sha256 ${hotspotDigest} · ${formatNumber(hotspotBytes)} B`),
    '</div>',
    `<section><h2>Top diff regions</h2><table><tr><th>tile</th><th>origin</th><th>size</th><th>diffPixels</th><th>diffRatio</th><th>maxChannelDiff</th></tr>${topHtml}</table></section>`,
    `<section><h2>Hotspot grid (${escapeHtml(String(cols))} cols)</h2><div class="grid" style="grid-template-columns:repeat(${escapeHtml(String(cols))},1fr)">${tileHtml}</div></section>`,
    reasonsHtml,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/**
 * Build a deterministic Markdown summary for one visual-diff report input
 * (same shape as `buildVisualDiffReport`). Pipe characters and newlines in
 * caller-supplied text are escaped so table rows stay intact. No images are
 * embedded; digests identify the screenshots.
 */
export function buildVisualDiffMarkdownReport(input = {}) {
  const report = buildVisualDiffReport(input);
  const lines = [];
  lines.push(report.gameId ? `# AIR visual diff — ${escapeMarkdownCell(report.gameId)}` : '# AIR visual diff');
  lines.push('');
  lines.push(`- schema: ${report.schema}`);
  lines.push(`- pass: ${report.pass} · windowValid=false · perfClaim=false`);
  if (report.summary) {
    lines.push(`- size: ${formatNumber(report.summary.width)}x${formatNumber(report.summary.height)} · identical: ${report.summary.identical ? 'yes' : 'no'}`);
  } else {
    lines.push('- summary: missing');
  }
  lines.push('');
  if (report.summary) {
    lines.push('| metric | value |');
    lines.push('| --- | --- |');
    lines.push(`| diffPixels | ${formatNumber(report.summary.diffPixels)} |`);
    lines.push(`| diffRatio | ${formatRatio(report.summary.diffRatio)} |`);
    lines.push(`| maxChannelDiff | ${formatNumber(report.summary.maxChannelDiff)} |`);
    lines.push(`| inkMass | ${formatRatio(report.summary.inkMass)} |`);
    lines.push(`| meanAbsDiff | ${formatRatio(report.summary.meanAbsDiff)} |`);
    lines.push(`| tolerance | ${formatNumber(report.summary.tolerance)} |`);
    lines.push(`| maskedPixels | ${formatNumber(report.summary.maskedPixels)} |`);
    lines.push(`| maskedDiffPixels | ${formatNumber(report.summary.maskedDiffPixels)} |`);
    if (typeof report.summary.hotspotTiles === 'number') {
      lines.push(`| hotspotTiles | ${formatNumber(report.summary.hotspotTiles)} |`);
    }
    lines.push('');
  }
  if (report.thresholdVerdict) {
    lines.push(`## Threshold verdict: ${report.thresholdVerdict.pass ? 'pass' : 'fail'} (hotspotTiles ${formatNumber(report.thresholdVerdict.hotspotTiles)} / max ${formatNumber(report.thresholdVerdict.maxHotspotTiles)})`);
    lines.push('');
  }
  lines.push('## Top diff regions');
  lines.push('');
  if (report.topRegions.length > 0) {
    lines.push('| tile | origin | size | diffPixels | diffRatio | maxChannelDiff |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const t of report.topRegions) {
      lines.push(`| ${escapeMarkdownCell(formatNumber(t.index))} | ${escapeMarkdownCell(`${formatNumber(t.x)},${formatNumber(t.y)}`)} | ${escapeMarkdownCell(`${formatNumber(t.width)}x${formatNumber(t.height)}`)} | ${escapeMarkdownCell(formatNumber(t.diffPixels))} | ${escapeMarkdownCell(formatRatio(t.diffRatio))} | ${escapeMarkdownCell(formatNumber(t.maxChannelDiff))} |`);
    }
  } else {
    lines.push('no differing tiles');
  }
  lines.push('');
  lines.push('## Images');
  lines.push('');
  lines.push(`- original sha256 ${report.images.original.sha256 || 'n/a'} (${formatNumber(report.images.original.byteLength)} B)`);
  lines.push(`- air sha256 ${report.images.air.sha256 || 'n/a'} (${formatNumber(report.images.air.byteLength)} B)`);
  lines.push(`- overlay sha256 ${report.images.overlay.sha256 || 'n/a'} (${formatNumber(report.images.overlay.byteLength)} B)`);
  const triptych = report.images.triptych || { sha256: null, byteLength: 0, present: false };
  const hotspotSheet = report.images.hotspotSheet || { sha256: null, byteLength: 0, present: false };
  lines.push(`- triptych sha256 ${triptych.sha256 || 'n/a'} (${formatNumber(triptych.byteLength)} B)${report.artifacts && report.artifacts.triptych ? ` (${escapeMarkdownCell(report.artifacts.triptych)})` : ''}`);
  lines.push(`- hotspotSheet sha256 ${hotspotSheet.sha256 || 'n/a'} (${formatNumber(hotspotSheet.byteLength)} B)${report.artifacts && report.artifacts.hotspotSheet ? ` (${escapeMarkdownCell(report.artifacts.hotspotSheet)})` : ''}`);
  if (report.reasons.length > 0) {
    lines.push('');
    lines.push('## Reasons');
    lines.push('');
    for (const reason of report.reasons) lines.push(`- ${escapeMarkdownCell(reason)}`);
  }
  lines.push('');
  return lines.join('\n');
}
