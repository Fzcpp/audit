/**
 * Raster cache for serialized SVG markup.
 *
 * createSvgRasterCache({ decodeImage }) rasterizes <svg> VNodes to image
 * handles through an injected decoder (browser: an <img> or
 * createImageBitmap backed decode; Node/tests: a fake). Results are cached
 * by the serialized markup plus target size, device-pixel ratio and color,
 * so identical renders decode once. The optional `color` option seeds the
 * inherited color (serializeSvgNode semantics); `overrideColor` forces the
 * root color and overrides any authored/resolved root color; `customProps`
 * (plain object or Map) supplies the var() scope for both (M742 — values
 * containing `var(...)` resolve against the scope and reject with
 * SERIALIZE_FAILED when they remain unresolvable). Concurrent
 * requests for the same key share one in-flight decode; failures reject with
 * a structured `SvgRasterError` and are never cached. markDirty(node)
 * drops every entry derived from the given node and from any registered
 * svg ancestor or descendant of it (so a mutation anywhere inside a cached
 * subtree, or on a host ancestor of it, invalidates), including in-flight
 * slots, which then resolve with a stale error instead of populating the
 * cache. markDirty(node, { exact: true }) (also exposed as
 * markDirtyExact(node)) drops only entries derived from that exact node;
 * the resource registry uses exact drops internally so invalidating one
 * svg never stales a nested svg entry sharing its cache. When exactly one
 * of width/height is given explicitly, the other dimension scales
 * proportionally to the viewBox aspect (or the authored width/height pair
 * aspect when there is no usable viewBox) instead of falling back to the
 * raw other dimension; the scaled dimension is rounded to an integer
 * logical size. M841: with no explicit size, a definite CSS width
 * (options.cssWidthPx, else the node's resolved/inline width) larger
 * than the derived logical width upscales the raster to that display
 * width (device size capped at MAX_DIM); explicit width/height always
 * win over the CSS width.
 *
 * Entries are bounded by `maxEntries` (default 512, `Infinity` for
 * unbounded legacy behavior): before inserting a new entry, settled
 * (successfully decoded) entries are evicted least-recently-inserted first;
 * in-flight entries are never evicted, so a burst of concurrent decodes may
 * exceed the bound until they settle, and an evicted entry simply re-decodes
 * on next request. Eviction keeps the default-mode `markDirty` walk and
 * `has()`/`size()` accounting consistent for every linked node.
 *
 * Pure JS: no host builtin imports, no host globals, no DOM access.
 */

import { serializeSvgNode, svgToDataUrl, svgCssWidthPxOf } from './serialize.mjs';

const DEFAULT_DPR = 1;
const DEFAULT_MAX_ENTRIES = 512;
const INFINITE_SENTINEL = Symbol('airSvgRasterInfinite');
const MAX_DIM = 8192;

export class SvgRasterError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'SvgRasterError';
    this.code = code;
    if (options.key !== undefined) this.key = options.key;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function fail(code, message, extra) {
  throw new SvgRasterError(code, message, extra);
}

function normalizeRasterDims(width, height) {
  const ok = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_DIM;
  if (!ok(width) || !ok(height)) {
    throw new SvgRasterError(
      'BAD_DIMENSIONS',
      `createSvgRasterCache.rasterize: width/height must be positive numbers <= ${MAX_DIM}`,
    );
  }
  return { width: Math.round(width), height: Math.round(height) };
}

function normalizeDpr(dpr) {
  if (dpr === null || dpr === undefined) return DEFAULT_DPR;
  const n = typeof dpr === 'number' ? dpr : Number(dpr);
  if (!Number.isFinite(n) || n <= 0) {
    throw new SvgRasterError(
      'BAD_DIMENSIONS',
      'createSvgRasterCache.rasterize: dpr must be a positive number',
    );
  }
  return n;
}

function viewBoxSize(node) {
  let vb = null;
  if (node && typeof node.getAttribute === 'function') {
    try { vb = node.getAttribute('viewBox') ?? node.getAttribute('viewbox'); }
    catch { vb = null; }
  }
  if (typeof vb !== 'string') {
    const entries = node && node._attrs instanceof Map
      ? node._attrs.entries()
      : (node && node.attributes instanceof Map ? node.attributes.entries() : []);
    for (const [k, v] of entries) {
      if (String(k).toLowerCase() === 'viewbox') { vb = v; break; }
    }
  }
  if (typeof vb !== 'string') return null;
  const parts = vb.trim().split(/[\s,]+/).filter(Boolean).map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  return { width: parts[2], height: parts[3] };
}

function attrDim(node, name) {
  if (node && typeof node.getAttribute === 'function') {
    try {
      const v = node.getAttribute(name);
      if (typeof v === 'string' && v.trim()) return v.trim();
    } catch { /* fall through */ }
  }
  return null;
}

function parseAttrSize(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d+\.?\d*|\.\d+)(?:px)?$/.exec(value.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function deriveRasterSize(node, width, height, cssWidthPx, dpr) {
  let w = width;
  let h = height;
  const vb = viewBoxSize(node);
  // Capture the authored pair BEFORE filling missing dimensions from the
  // explicit options or the viewBox; otherwise the one-sided authored-pair
  // fallback below can only ever see a 1:1 (already-filled) ratio.
  const authoredW = parseAttrSize(attrDim(node, 'width'));
  const authoredH = parseAttrSize(attrDim(node, 'height'));
  if (w === null || w === undefined) w = authoredW;
  if (h === null || h === undefined) h = authoredH;
  if ((w === null || w === undefined) && vb && vb.width > 0) w = vb.width;
  if ((h === null || h === undefined) && vb && vb.height > 0) h = vb.height;
  const explicitW = width !== null && width !== undefined;
  const explicitH = height !== null && height !== undefined;
  // M841: exactly one authored axis + a usable viewBox rescales the
  // missing axis through the viewBox aspect instead of taking the raw
  // viewBox size for it (`width='32' viewBox='0 0 100 50'` => 32x16).
  if (!explicitW && !explicitH && vb && vb.width > 0 && vb.height > 0
    && ((authoredW !== null) !== (authoredH !== null))
    && w !== null && w !== undefined && h !== null && h !== undefined) {
    if (authoredW !== null) h = Math.round((w * vb.height) / vb.width);
    else w = Math.round((h * vb.width) / vb.height);
  }
  if (explicitW !== explicitH && w !== null && w !== undefined && h !== null && h !== undefined) {
    let ratioW = 0;
    let ratioH = 0;
    if (vb && vb.width > 0 && vb.height > 0) {
      ratioW = vb.width;
      ratioH = vb.height;
    } else if (authoredW > 0 && authoredH > 0) {
      ratioW = authoredW;
      ratioH = authoredH;
    }
    if (ratioW > 0 && ratioH > 0) {
      if (explicitW) h = Math.round((w * ratioH) / ratioW);
      else w = Math.round((h * ratioW) / ratioH);
    }
  }
  if (w === null || w === undefined || h === null || h === undefined) {
    throw new SvgRasterError(
      'BAD_DIMENSIONS',
      'createSvgRasterCache.rasterize: could not determine raster size (pass {width, height} or set viewBox/width/height on the node)',
    );
  }
  // M841: no explicit size + a definite CSS width larger than the derived
  // logical width rasterizes at the CSS display size (capped so the
  // device-pixel size stays within MAX_DIM) instead of upscaling a
  // viewBox-sized bitmap ~9x. Explicit width/height always win.
  if (!explicitW && !explicitH
    && typeof cssWidthPx === 'number' && Number.isFinite(cssWidthPx) && cssWidthPx > 0
    && w > 0 && h > 0) {
    const cap = typeof dpr === 'number' && Number.isFinite(dpr) && dpr > 0
      ? MAX_DIM / dpr
      : MAX_DIM;
    const targetW = Math.min(cssWidthPx, cap);
    if (targetW > w) {
      const targetH = Math.round((targetW * h) / w);
      w = targetW;
      if (targetH > 0) h = targetH;
    }
  }
  return { width: w, height: h };
}

/**
 * @param {{decodeImage: (src: string, request: {width: number, height: number, dpr: number}) => Promise<{image: *, width: number, height: number}>, maxEntries?: number}} options
 *   decodeImage receives the data URL produced by svgToDataUrl plus the
 *   requested raster bitmap size in device pixels (logical size * dpr; the
 *   same size is baked into the serialized SVG root width/height). It must
 *   resolve with the decoded image and its pixel size (>= requested size).
 *   rasterize() resolves with `{key, width, height, image}` where width and
 *   height are the decoded bitmap's pixel dimensions reported by decodeImage
 *   (physical pixels, i.e. logical size * dpr when the decoder matches the
 *   request).
 */
function normalizeCacheMaxEntries(value) {
  if (value === null || value === undefined) return DEFAULT_MAX_ENTRIES;
  if (typeof value === 'number') {
    if (value === Infinity) return INFINITE_SENTINEL;
    if (Number.isInteger(value) && value >= 1) return value;
  }
  throw new TypeError('createSvgRasterCache: maxEntries must be a positive integer or Infinity');
}

export function createSvgRasterCache(options = {}) {
  const decodeImage = options && typeof options === 'object'
    ? options.decodeImage
    : undefined;
  if (typeof decodeImage !== 'function') {
    throw new TypeError('createSvgRasterCache: options.decodeImage function is required');
  }
  const maxEntries = normalizeCacheMaxEntries(
    options && typeof options === 'object' ? options.maxEntries : undefined,
  );
  const bounded = maxEntries !== INFINITE_SENTINEL;

  const entries = new Map();
  const byNode = new Map();

  function linkNode(node, key, entry) {
    if (entry && entry.nodes instanceof Set) entry.nodes.add(node);
    let set = byNode.get(node);
    if (!set) {
      set = new Set();
      byNode.set(node, set);
    }
    set.add(key);
  }

  function unlinkNode(node, key) {
    const set = byNode.get(node);
    if (!set) return;
    set.delete(key);
    if (set.size === 0) byNode.delete(node);
  }

  function evictToFit() {
    if (!bounded) return;
    while (entries.size >= maxEntries) {
      let evicted = false;
      for (const [oldKey, oldEntry] of entries) {
        if (oldEntry.settled) {
          dropEntry(oldKey, oldEntry);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  }

  function dropEntry(key, entry) {
    if (!entry || entries.get(key) !== entry) return false;
    entries.delete(key);
    if (entry.nodes instanceof Set) {
      for (const node of entry.nodes) unlinkNode(node, key);
      entry.nodes.clear();
    }
    return true;
  }

  function markDirty(node, options) {
    if (!node || (typeof node !== 'object' && typeof node !== 'function')) return 0;
    const exactOnly = Boolean(options && typeof options === 'object' && options.exact);
    const affected = new Set();
    if (exactOnly) {
      if (byNode.has(node)) affected.add(node);
    } else {
      const seen = new Set();
      let ancestor = node;
      while (ancestor && (typeof ancestor === 'object' || typeof ancestor === 'function') && !seen.has(ancestor)) {
        seen.add(ancestor);
        if (byNode.has(ancestor)) affected.add(ancestor);
        ancestor = ancestor.parentNode;
      }
      const stack = [node];
      const visited = new Set();
      while (stack.length > 0) {
        const current = stack.pop();
        if (!current || (typeof current !== 'object' && typeof current !== 'function')) continue;
        if (visited.has(current)) continue;
        visited.add(current);
        if (byNode.has(current)) affected.add(current);
        const kids = Array.isArray(current.childNodes) ? current.childNodes : [];
        for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
      }
    }
    const keys = new Set();
    for (const affectedNode of affected) {
      const set = byNode.get(affectedNode);
      if (!set) continue;
      for (const key of [...set]) keys.add(key);
    }
    let dropped = 0;
    for (const key of keys) {
      const entry = entries.get(key);
      if (!entry) {
        for (const affectedNode of affected) unlinkNode(affectedNode, key);
        continue;
      }
      entry.stale = true;
      if (dropEntry(key, entry)) dropped += 1;
    }
    for (const affectedNode of affected) {
      if (byNode.has(affectedNode) && byNode.get(affectedNode).size === 0) byNode.delete(affectedNode);
    }
    return dropped;
  }

  async function rasterize(svgNode, rasterOptions = {}) {
    const opts = rasterOptions ?? {};
    if (!svgNode || typeof svgNode !== 'object') {
      throw new SvgRasterError(
        'BAD_NODE',
        'createSvgRasterCache.rasterize: an <svg> node is required',
      );
    }
    const dpr = normalizeDpr(opts.dpr);
    // M841: definite CSS display width for the no-explicit-size upscale
    // (explicit options.cssWidthPx wins; else the node's resolved/inline
    // width via svgCssWidthPxOf — unconvertible widths keep intrinsic).
    let cssWidthPx = null;
    if (typeof opts.cssWidthPx === 'number' && Number.isFinite(opts.cssWidthPx) && opts.cssWidthPx > 0) {
      cssWidthPx = opts.cssWidthPx;
    } else {
      try {
        const css = svgCssWidthPxOf(svgNode, {
          resolveStyle: opts.resolveStyle,
          rootFontSize: opts.rootFontSize,
        });
        if (css && css.kind === 'px' && css.value > 0) cssWidthPx = css.value;
      } catch {
        cssWidthPx = null;
      }
    }
    const base = deriveRasterSize(svgNode, opts.width, opts.height, cssWidthPx, dpr);
    const { width, height } = normalizeRasterDims(base.width * dpr, base.height * dpr);
    const color = typeof opts.color === 'string' && opts.color.trim()
      ? opts.color.trim()
      : undefined;
    const overrideColor = typeof opts.overrideColor === 'string' && opts.overrideColor.trim()
      ? opts.overrideColor.trim()
      : undefined;

    let markup;
    try {
      markup = serializeSvgNode(svgNode, {
        width,
        height,
        color,
        overrideColor,
        customProps: opts.customProps,
        resolveStyle: opts.resolveStyle,
      });
    } catch (err) {
      if (err instanceof SvgRasterError) throw err;
      throw new SvgRasterError(
        'SERIALIZE_FAILED',
        `createSvgRasterCache.rasterize: failed to serialize <svg> node (${err && err.message ? err.message : String(err)})`,
        { cause: err },
      );
    }

    const keyColor = overrideColor !== undefined ? overrideColor : (color ?? '');
    const key = `${base.width}x${base.height}@${dpr}|${keyColor}|${markup}`;
    const existing = entries.get(key);
    if (existing) {
      linkNode(svgNode, key, existing);
      return existing.promise.then((r) => ({ ...r }));
    }

    evictToFit();
    const entry = { key, nodes: new Set(), stale: false, promise: null, settled: false };
    entries.set(key, entry);
    linkNode(svgNode, key, entry);

    entry.promise = (async () => {
      try {
        let src;
        try {
          src = svgToDataUrl(markup);
        } catch (err) {
          throw new SvgRasterError(
            'SERIALIZE_FAILED',
            `createSvgRasterCache.rasterize: failed to encode SVG data URL (${err && err.message ? err.message : String(err)})`,
            { key, cause: err },
          );
        }
        let decoded;
        try {
          decoded = await decodeImage(src, { width, height, dpr });
        } catch (err) {
          throw new SvgRasterError(
            'DECODE_FAILED',
            `createSvgRasterCache.rasterize: decodeImage failed (${err && err.message ? err.message : String(err)})`,
            { key, cause: err },
          );
        }
        if (!decoded || typeof decoded !== 'object'
          || decoded.image === null || decoded.image === undefined
          || !Number.isFinite(Number(decoded.width))
          || !Number.isFinite(Number(decoded.height))
          || Number(decoded.width) <= 0 || Number(decoded.height) <= 0) {
          throw new SvgRasterError(
            'DECODE_FAILED',
            'createSvgRasterCache.rasterize: decodeImage must resolve with {image, width, height}',
            { key },
          );
        }
        if (Number(decoded.width) < width || Number(decoded.height) < height) {
          throw new SvgRasterError(
            'DECODE_FAILED',
            `createSvgRasterCache.rasterize: decoded image ${Number(decoded.width)}x${Number(decoded.height)} is smaller than requested ${width}x${height}`,
            { key },
          );
        }
        if (entry.stale || entries.get(key) !== entry) {
          throw new SvgRasterError(
            'STALE',
            'createSvgRasterCache.rasterize: entry was invalidated while decoding',
            { key },
          );
        }
        entry.settled = true;
        return {
          key,
          width: Number(decoded.width),
          height: Number(decoded.height),
          image: decoded.image,
        };
      } catch (err) {
        dropEntry(key, entry);
        throw err;
      }
    })();
    entry.promise.catch(() => {});

    const result = await entry.promise;
    return { ...result };
  }

  return {
    rasterize,
    markDirty,
    markDirtyExact(node) {
      return markDirty(node, { exact: true });
    },
    has(svgNode) {
      const set = byNode.get(svgNode);
      return Boolean(set && set.size > 0);
    },
    size() {
      return entries.size;
    },
    get maxEntries() {
      return bounded ? maxEntries : Infinity;
    },
    clear() {
      for (const entry of entries.values()) {
        entry.stale = true;
        if (entry.nodes instanceof Set) entry.nodes.clear();
      }
      entries.clear();
      byNode.clear();
    },
    keys() {
      return [...entries.keys()];
    },
  };
}
