/**
 * Host platform view helpers for the AIR1 assembly layer.
 *
 * Pure JS: combines injected platform methods (air-contracts/platform-contract.mjs) without
 * touching any ambient host object. A platform view only overrides the few hooks the assembly
 * needs (fixed viewport, fetchBytes injection, disabled glyph rasterization) and forwards the
 * remaining contract methods to the original platform.
 */

import { PLATFORM_METHODS, validatePlatform } from '../air-contracts/platform-contract.mjs';
import {
  applySafeAreaInsetsToViewport,
  hasSafeAreaInsetSource,
  readSafeAreaInsetsFromSource,
} from '../viewport-env/safe-area.mjs';
import { AIR_ASSEMBLY_ERROR, airAssemblyError, errorMessage } from './errors.mjs';

export const DEFAULT_VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });

const PLATFORM_EXTRA_METHODS = Object.freeze(['publishDiagnostics', 'readDiagnostics']);

const UNREADABLE_FIELD = Symbol('platform-view.unreadable-field');

function safeField(obj, key) {
  try {
    return obj[key];
  } catch {
    return UNREADABLE_FIELD;
  }
}

function safeNumber(value) {
  if (value === UNREADABLE_FIELD) return NaN;
  try {
    return Number(value);
  } catch {
    return NaN;
  }
}

function safeFieldNumber(obj, key) {
  return safeNumber(safeField(obj, key));
}

function safeString(value) {
  if (value === UNREADABLE_FIELD) return '<unreadable>';
  try {
    return String(value);
  } catch {
    return '<unprintable>';
  }
}

/**
 * Normalize a loose viewport-ish value (live platform readings) with fallbacks.
 * Each field that is missing, non-finite, or <= 0 falls back to the corresponding
 * fallback field (itself sanitized against DEFAULT_VIEWPORT), so the result is
 * always a finite positive { width, height, dpr }.
 */
export function normalizeViewportLoose(raw, fallback = DEFAULT_VIEWPORT) {
  const fallbackObj = fallback && typeof fallback === 'object' ? fallback : DEFAULT_VIEWPORT;
  const fallbackWidth = safeFieldNumber(fallbackObj, 'width');
  const fallbackHeight = safeFieldNumber(fallbackObj, 'height');
  const fallbackDpr = safeFieldNumber(fallbackObj, 'dpr');
  const base = {
    width: Number.isFinite(fallbackWidth) && fallbackWidth > 0 ? fallbackWidth : DEFAULT_VIEWPORT.width,
    height: Number.isFinite(fallbackHeight) && fallbackHeight > 0 ? fallbackHeight : DEFAULT_VIEWPORT.height,
    dpr: Number.isFinite(fallbackDpr) && fallbackDpr > 0 ? fallbackDpr : DEFAULT_VIEWPORT.dpr,
  };
  const src = raw && typeof raw === 'object' ? raw : {};
  const w = safeFieldNumber(src, 'width');
  const h = safeFieldNumber(src, 'height');
  const dprValue = safeField(src, 'dpr');
  const dprMissing = dprValue === undefined || dprValue === null || dprValue === UNREADABLE_FIELD;
  const dprRaw = dprMissing ? 1 : safeNumber(dprValue);
  const width = Number.isFinite(w) && w > 0 ? w : base.width;
  const height = Number.isFinite(h) && h > 0 ? h : base.height;
  const dpr = !dprMissing && Number.isFinite(dprRaw) && dprRaw > 0 ? dprRaw : base.dpr;
  const viewport = { width, height, dpr };
  if (!hasSafeAreaInsetSource(src)) return viewport;
  return applySafeAreaInsetsToViewport(viewport, readSafeAreaInsetsFromSource(src, width, height));
}

const VIEWPORT_CACHE_LIMIT = 64;
const viewportCache = new Map();

function cachedViewport(width, height, dpr) {
  const key = `${width},${height},${dpr}`;
  const hit = viewportCache.get(key);
  if (hit !== undefined) return hit;
  const frozen = Object.freeze({ width, height, dpr });
  if (viewportCache.size >= VIEWPORT_CACHE_LIMIT) {
    viewportCache.delete(viewportCache.keys().next().value);
  }
  viewportCache.set(key, frozen);
  return frozen;
}

/**
 * Resolve the assembly viewport option.
 * - undefined/null: read platform.getViewport() once (loose fallback on failure).
 * - function: invoke it (a returned invalid viewport throws INVALID_OPTIONS).
 * - object: validated strict shape { width > 0, height > 0, dpr > 0 }.
 * Plain strict viewports reuse a frozen cached object keyed by the resolved
 * scalar tuple so repeated reads of an unchanged viewport allocate nothing;
 * safe-area carriers stay fresh per call because they carry host insets.
 */
export function resolveViewportOption(platform, option) {
  if (option === undefined || option === null) {
    let raw = null;
    if (platform && typeof platform.getViewport === 'function') {
      try {
        raw = platform.getViewport();
      } catch (_viewportError) {
        raw = null;
      }
    }
    return normalizeViewportLoose(raw, DEFAULT_VIEWPORT);
  }
  let raw = option;
  if (typeof option === 'function') {
    try {
      raw = option();
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAir1RuntimeAssembly: viewport function threw: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: viewport must be an object { width, height, dpr } or a function returning one',
    );
  }
  const widthValue = safeField(raw, 'width');
  const heightValue = safeField(raw, 'height');
  const dprValue = safeField(raw, 'dpr');
  const width = safeNumber(widthValue);
  const height = safeNumber(heightValue);
  const dprRaw = dprValue === undefined || dprValue === null ? 1 : safeNumber(dprValue);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      `createAir1RuntimeAssembly: viewport width/height must be positive finite numbers, got ${safeString(widthValue)}x${safeString(heightValue)}`,
    );
  }
  if (!Number.isFinite(dprRaw) || dprRaw <= 0) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      `createAir1RuntimeAssembly: viewport dpr must be a positive finite number, got ${safeString(dprValue)}`,
    );
  }
  if (!hasSafeAreaInsetSource(raw)) return cachedViewport(width, height, dprRaw);
  const viewport = { width, height, dpr: dprRaw };
  return applySafeAreaInsetsToViewport(viewport, readSafeAreaInsetsFromSource(raw, width, height));
}

/**
 * Build a platform object that forwards the 13 contract methods to `platform` and applies
 * `overrides` for the named hooks. Returns the original platform when no override is present.
 */
export function createPlatformView(platform, overrides = {}) {
  const overrideKeys = [];
  if (overrides && typeof overrides === 'object') {
    for (const key of Object.keys(overrides)) {
      if (overrides[key] !== undefined) overrideKeys.push(key);
    }
  }
  if (overrideKeys.length === 0) return platform;
  if (!platform || (typeof platform !== 'object' && typeof platform !== 'function')) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.PLATFORM_INVALID,
      'createPlatformView: platform missing required method(s): getScreenCanvas, getWebGL2Context, getViewport, now, requestFrame, cancelFrame, loadFont, rasterizeGlyph, decodeImage, fetchBytes, onInput, onResize, createDocumentShim',
      { missing: [...PLATFORM_METHODS] },
    );
  }
  const view = {};
  for (const name of PLATFORM_METHODS) {
    if (Object.prototype.hasOwnProperty.call(overrides, name) && overrides[name] !== undefined) {
      view[name] = overrides[name];
    } else {
      const member = platform[name];
      view[name] = typeof member === 'function' ? member.bind(platform) : member;
    }
  }
  for (const name of PLATFORM_EXTRA_METHODS) {
    if (Object.prototype.hasOwnProperty.call(overrides, name) && overrides[name] !== undefined) {
      view[name] = overrides[name];
    } else if (typeof platform[name] === 'function') {
      view[name] = platform[name].bind(platform);
    }
  }
  const check = validatePlatform(view);
  if (!check.ok) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.PLATFORM_INVALID,
      `createPlatformView: platform missing required method(s): ${check.missing.join(', ')}`,
      { missing: check.missing },
    );
  }
  return view;
}
