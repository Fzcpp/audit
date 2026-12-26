/**
 * Host platform view helpers for the AIR1 assembly layer.
 *
 * Pure JS: combines injected platform methods (air-contracts/platform-contract.mjs) without
 * touching any ambient host object. A platform view only overrides the few hooks the assembly
 * needs (fixed viewport, fetchBytes injection, disabled glyph rasterization) and forwards the
 * remaining contract methods to the original platform.
 */

import { PLATFORM_METHODS, validatePlatform } from '../air-contracts/platform-contract.mjs';
import { AIR_ASSEMBLY_ERROR, airAssemblyError, errorMessage } from './errors.mjs';

export const DEFAULT_VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });

const PLATFORM_EXTRA_METHODS = Object.freeze(['publishDiagnostics', 'readDiagnostics']);

/**
 * Normalize a loose viewport-ish value (live platform readings) with fallbacks.
 * Invalid width/height fall back to the supplied fallback; dpr <= 0 or non-finite becomes 1.
 */
export function normalizeViewportLoose(raw, fallback = DEFAULT_VIEWPORT) {
  const base = fallback && typeof fallback === 'object' ? fallback : DEFAULT_VIEWPORT;
  const src = raw && typeof raw === 'object' ? raw : {};
  const w = Number(src.width);
  const h = Number(src.height);
  const dprRaw = src.dpr === undefined || src.dpr === null ? 1 : Number(src.dpr);
  const width = Number.isFinite(w) && w > 0 ? w : base.width;
  const height = Number.isFinite(h) && h > 0 ? h : base.height;
  const dpr = Number.isFinite(dprRaw) && dprRaw > 0 ? dprRaw : base.dpr;
  return { width, height, dpr };
}

/**
 * Resolve the assembly viewport option.
 * - undefined/null: read platform.getViewport() once (loose fallback on failure).
 * - function: invoke it (a returned invalid viewport throws INVALID_OPTIONS).
 * - object: validated strict shape { width > 0, height > 0, dpr > 0 }.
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
  const width = Number(raw.width);
  const height = Number(raw.height);
  const dprRaw = raw.dpr === undefined || raw.dpr === null ? 1 : Number(raw.dpr);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      `createAir1RuntimeAssembly: viewport width/height must be positive finite numbers, got ${String(raw.width)}x${String(raw.height)}`,
    );
  }
  if (!Number.isFinite(dprRaw) || dprRaw <= 0) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      `createAir1RuntimeAssembly: viewport dpr must be a positive finite number, got ${String(raw.dpr)}`,
    );
  }
  return { width, height, dpr: dprRaw };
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
