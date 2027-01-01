/**
 * Media query evaluation leaf: matchesMedia and its private viewport/feature
 * normalization helpers and module-level memo caches. Self-contained pure ESM
 * (browser / Node compatible, host-neutral); does not import the style cascade
 * module so consumers that only evaluate media queries avoid loading it.
 */
import { getSafeAreaInsets } from '../viewport-env/safe-area.mjs';

/**
 * Normalize the `prefers-reduced-motion` state carried by a viewport-like
 * value (M811): accepts `prefersReducedMotion` / `prefers-reduced-motion` /
 * `reducedMotion` (EnvState getter and plain objects), booleans and the
 * `reduce` / `no-preference` keywords. Anything else defaults to
 * `no-preference`, mirroring `viewport-env/env-state.mjs` readEnvFeature.
 * @param {*} viewport
 * @returns {'reduce'|'no-preference'}
 */
function normalizeReducedMotionValue(raw) {
  if (raw === undefined || raw === null) return 'no-preference';
  if (typeof raw === 'boolean') return raw ? 'reduce' : 'no-preference';
  const v = String(raw).trim().toLowerCase();
  return v === 'reduce' ? 'reduce' : 'no-preference';
}

const POINTER_KEYWORDS = new Set(['coarse', 'fine', 'none']);
const HOVER_KEYWORDS = new Set(['hover', 'none']);

// M848: defensive field read for media duck-types. A throwing getter on
// one source must not crash media evaluation — the read falls through to
// the next source (viewport > env > media) or the sensible default.
function readMediaField(source, camelKey, kebabKey) {
  if (!source || typeof source !== 'object') return undefined;
  try {
    if (camelKey !== kebabKey && source[camelKey] !== undefined) return source[camelKey];
    return source[kebabKey];
  } catch {
    return undefined;
  }
}

function mediaFieldValue(sources, camelKey, kebabKey) {
  for (const source of sources) {
    const v = readMediaField(source, camelKey, kebabKey);
    if (v !== undefined) return v;
  }
  return undefined;
}

function normalizePointerValue(raw) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return null;
  const v = String(raw).trim().toLowerCase();
  return POINTER_KEYWORDS.has(v) ? v : null;
}

function normalizeHoverValue(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'boolean') return raw ? 'hover' : 'none';
  const v = String(raw).trim().toLowerCase();
  return HOVER_KEYWORDS.has(v) ? v : null;
}

// M848 primary pointer/hover capability for a viewport-like source chain
// (plain `{ width, height }` object, EnvState instance/snapshot, or the
// resolver `{ env, media }` duck-types). Spellings mirror
// `viewport-env/env-state.mjs` readEnvFeature; missing/invalid values
// fail closed to the desktop defaults (`fine` / `hover`).
function normalizePointerFromSources(sources) {
  const direct = normalizePointerValue(mediaFieldValue(sources, 'pointer', 'pointer'));
  if (direct !== null) return direct;
  const coarse = mediaFieldValue(sources, 'pointerCoarse', 'pointer-coarse');
  if (coarse === true) return 'coarse';
  if (coarse === false) return 'fine';
  return 'fine';
}

function normalizeHoverFromSources(sources) {
  const v = normalizeHoverValue(mediaFieldValue(sources, 'hover', 'hover'));
  return v !== null ? v : 'hover';
}

function normalizeReducedMotionFromSources(sources) {
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    let raw;
    try {
      raw = source.prefersReducedMotion;
      if (raw === undefined) raw = source['prefers-reduced-motion'];
      if (raw === undefined) raw = source.reducedMotion;
    } catch {
      continue;
    }
    if (raw !== undefined) return normalizeReducedMotionValue(raw);
  }
  return 'no-preference';
}

/**
 * Parse an aspect-ratio value: a finite non-negative number, a decimal
 * string, or an `a/b` ratio string (denominator > 0). Returns null for
 * anything else (fail-closed at the call site).
 * @param {*} raw
 * @returns {number|null}
 */
function parseAspectRatioValue(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw !== 'string') return null;
  const text = raw.trim().toLowerCase();
  if (!text) return null;
  if (text.includes('/')) {
    const parts = text.split('/');
    if (parts.length !== 2) return null;
    const numText = parts[0].trim();
    const denText = parts[1].trim();
    if (!numText || !denText) return null;
    const num = Number(numText);
    const den = Number(denText);
    if (!Number.isFinite(num) || !Number.isFinite(den) || num < 0 || den <= 0) return null;
    return num / den;
  }
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function aspectRatioEquals(actual, target) {
  if (actual === null || target === null) return false;
  return Math.abs(actual - target) <= 1e-9 * Math.max(1, Math.abs(target));
}

const ZERO_SAFE_AREA = Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });
const normalizeViewportMemo = new WeakMap();

function readMediaScalar(source, camelKey, kebabKey) {
  if (!source || typeof source !== 'object') return undefined;
  try {
    const a = source[camelKey];
    if (a !== undefined) return a;
    return kebabKey !== camelKey ? source[kebabKey] : a;
  } catch {
    return undefined;
  }
}

function readReducedMotionRaw(s) {
  if (!s || typeof s !== 'object') return undefined;
  try {
    let rm = s.prefersReducedMotion;
    if (rm === undefined) rm = s['prefers-reduced-motion'];
    if (rm === undefined) rm = s.reducedMotion;
    return rm;
  } catch {
    return undefined;
  }
}

function snapshotViewportSources(refs) {
  const fields = [];
  for (let i = 0; i < refs.length; i++) {
    const s = refs[i];
    if (!s || typeof s !== 'object') {
      fields.push(undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined);
      continue;
    }
    fields.push(
      s.width,
      s.height,
      readMediaScalar(s, 'pointer', 'pointer'),
      readMediaScalar(s, 'pointerCoarse', 'pointer-coarse'),
      readMediaScalar(s, 'hover', 'hover'),
      readMediaScalar(s, 'anyPointer', 'any-pointer'),
      readMediaScalar(s, 'anyHover', 'any-hover'),
      readMediaScalar(s, 'aspectRatio', 'aspect-ratio'),
      readReducedMotionRaw(s),
    );
  }
  return fields;
}

function viewportSnapshotMatches(refs, fields) {
  for (let i = 0; i < refs.length; i++) {
    const s = refs[i];
    const idx = i * 9;
    if (!s || typeof s !== 'object') continue;
    if (
      s.width !== fields[idx] || s.height !== fields[idx + 1]
      || readMediaScalar(s, 'pointer', 'pointer') !== fields[idx + 2]
      || readMediaScalar(s, 'pointerCoarse', 'pointer-coarse') !== fields[idx + 3]
      || readMediaScalar(s, 'hover', 'hover') !== fields[idx + 4]
      || readMediaScalar(s, 'anyPointer', 'any-pointer') !== fields[idx + 5]
      || readMediaScalar(s, 'anyHover', 'any-hover') !== fields[idx + 6]
      || readMediaScalar(s, 'aspectRatio', 'aspect-ratio') !== fields[idx + 7]
      || readReducedMotionRaw(s) !== fields[idx + 8]
    ) return false;
  }
  return true;
}

function normalizeViewport(viewport, mediaSources) {
  if (!viewport || typeof viewport !== 'object') {
    return buildNormalizedViewport({}, viewport, []);
  }
  const v = viewport;
  let nestedEnv;
  let nestedMedia;
  let envSource;
  let mediaSource;
  try {
    nestedEnv = v.env;
    nestedMedia = v.media;
    envSource = mediaSources && typeof mediaSources === 'object' ? mediaSources.env : undefined;
    mediaSource = mediaSources && typeof mediaSources === 'object' ? mediaSources.media : undefined;
  } catch {
    return buildNormalizedViewport(v, viewport, [v]);
  }
  const cached = normalizeViewportMemo.get(v);
  if (cached && cached.envSource === envSource && cached.mediaSource === mediaSource) {
    if (
      nestedEnv === cached.refs[1] && nestedMedia === cached.refs[2]
      && getSafeAreaInsets(viewport) === cached.saRef
      && viewportSnapshotMatches(cached.refs, cached.fields)
    ) {
      return cached.result;
    }
  }
  const refs = [v, nestedEnv, nestedMedia, envSource, mediaSource];
  const sources = refs.filter((s) => s && typeof s === 'object');
  const result = buildNormalizedViewport(v, viewport, sources);
  normalizeViewportMemo.set(v, {
    envSource,
    mediaSource,
    saRef: result.safeAreaInsets,
    refs,
    fields: snapshotViewportSources(refs),
    result,
  });
  return result;
}

function buildNormalizedViewport(v, viewport, sources) {
  let width = 0;
  let height = 0;
  try { width = Number.isFinite(Number(v.width)) ? Number(v.width) : 0; } catch { width = 0; }
  try { height = Number.isFinite(Number(v.height)) ? Number(v.height) : 0; } catch { height = 0; }
  const safeAreaInsets = viewport && typeof viewport === 'object'
    ? getSafeAreaInsets(viewport)
    : ZERO_SAFE_AREA;
  const pointer = normalizePointerFromSources(sources);
  const hover = normalizeHoverFromSources(sources);
  const anyPointerRaw = normalizePointerValue(mediaFieldValue(sources, 'anyPointer', 'any-pointer'));
  const anyHoverRaw = normalizeHoverValue(mediaFieldValue(sources, 'anyHover', 'any-hover'));
  const aspectRaw = parseAspectRatioValue(mediaFieldValue(sources, 'aspectRatio', 'aspect-ratio'));
  return {
    width,
    height,
    safeAreaInsets,
    prefersReducedMotion: normalizeReducedMotionFromSources(sources),
    pointer,
    hover,
    anyPointer: anyPointerRaw !== null ? anyPointerRaw : pointer,
    anyHover: anyHoverRaw !== null ? anyHoverRaw : hover,
    // M848: an explicit positive `aspectRatio` source field (EnvState
    // getter / snapshot duck-type) wins; otherwise derive from
    // width/height like env-state `aspectValue`. Zero height → null
    // (aspect features fail closed at the call site).
    aspectRatio: aspectRaw !== null && aspectRaw > 0 ? aspectRaw : (height > 0 ? width / height : null),
  };
}

function viewportMediaKey(vp) {
  return `${vp.width}|${vp.height}|${vp.prefersReducedMotion}|${vp.pointer}|${vp.hover}|${vp.anyPointer}|${vp.anyHover}|${vp.aspectRatio}`;
}

/**
 * Evaluate a media query string (or object form) against a viewport.
 * Comma-separated groups are OR; features inside a group are AND.
 * Unknown features and invalid values fail closed (false). Supported:
 * width/height features, `prefers-reduced-motion` (`reduce` /
 * `no-preference` / bare; M811), `(pointer: coarse|fine|none)`,
 * `(hover: hover|none)`, `(any-pointer: ...)` / `(any-hover: ...)` and
 * bare `(pointer)` / `(hover)` / `(any-pointer)` / `(any-hover)`
 * (true unless the value is `none`), and `(aspect-ratio)` /
 * `(min-aspect-ratio)` / `(max-aspect-ratio)` with ratio or decimal
 * values (M848). The viewport may be a plain `{ width, height }`
 * object, an EnvState-shaped duck-type, or carry extra `env` / `media`
 * fields whose pointer/hover/any/aspect fields feed the evaluation
 * (precedence: viewport field > `env` > `media`; missing state defaults
 * to `pointer: fine` / `hover: hover` with `any-*` mirroring them).
 * Bare `(aspect-ratio)` requires a positive height. The object form
 * accepts `{ minWidth, maxWidth, minHeight, maxHeight, width, height,
 * prefersReducedMotion, pointer, hover, anyPointer, anyHover,
 * aspectRatio, minAspectRatio, maxAspectRatio }` (camelCase or kebab
 * keys; booleans accepted where env-state accepts them; invalid values
 * fail closed; `undefined` fields are ignored).
 *
 * @param {string|object|Array|null|undefined} media
 * @param {{width:number,height:number,prefersReducedMotion?:string|boolean,pointer?:string,hover?:string,anyPointer?:string,anyHover?:string,aspectRatio?:number|string,env?:object,media?:object}} [viewport]
 * @returns {boolean}
 */
const MEDIA_RESULT_MEMO_LIMIT = 1024;
const standaloneMediaStringMemo = new Map();
const standaloneMediaObjMemo = new WeakMap();

// M1282: fingerprint of an object-form media query's own fields. Callers
// may mutate the media object in place (live viewport reconfiguration);
// the object memo must key on the current field values, not identity
// alone, or a mutated query keeps serving the stale result at the same
// viewport. Fields mirror `matchesMediaObject`; a throwing getter fails
// closed to a per-call unique value (no memo hit).
const MEDIA_OBJECT_FIELDS = Object.freeze([
  ['minWidth', 'min-width'],
  ['maxWidth', 'max-width'],
  ['minHeight', 'min-height'],
  ['maxHeight', 'max-height'],
  ['width', 'width'],
  ['height', 'height'],
  ['prefersReducedMotion', 'prefers-reduced-motion'],
  ['reducedMotion', 'reduced-motion'],
  ['pointer', 'pointer'],
  ['hover', 'hover'],
  ['anyPointer', 'any-pointer'],
  ['anyHover', 'any-hover'],
  ['aspectRatio', 'aspect-ratio'],
  ['minAspectRatio', 'min-aspect-ratio'],
  ['maxAspectRatio', 'max-aspect-ratio'],
]);

function mediaObjectFingerprint(media) {
  if (!media || typeof media !== 'object' || Array.isArray(media)) return '';
  try {
    let fp = '';
    for (let i = 0; i < MEDIA_OBJECT_FIELDS.length; i++) {
      const [camel, kebab] = MEDIA_OBJECT_FIELDS[i];
      const v = mediaFieldValue([media], camel, kebab);
      fp += `${v === undefined ? '' : typeof v}:${v === undefined ? '' : String(v)}\u0001`;
    }
    return fp;
  } catch {
    return `throw:${Math.random()}`;
  }
}

function matchMediaStringUncached(media, vp) {
  for (const group of media.split(',')) {
    if (matchMediaGroup(group, vp)) return true;
  }
  return false;
}

function matchesMediaResolved(media, vp, vpKey, stringMemo, objMemo) {
  if (media === null || media === undefined || media === '') return true;
  if (Array.isArray(media)) {
    for (let i = 0; i < media.length; i++) {
      if (matchesMediaResolved(media[i], vp, vpKey, stringMemo, objMemo)) return true;
    }
    return false;
  }
  if (typeof media === 'string') {
    if (stringMemo) {
      const key = `${vpKey}|${media}`;
      const hit = stringMemo.get(key);
      if (hit !== undefined) return hit;
      const result = matchMediaStringUncached(media, vp);
      if (stringMemo.size >= MEDIA_RESULT_MEMO_LIMIT) stringMemo.clear();
      stringMemo.set(key, result);
      return result;
    }
    return matchMediaStringUncached(media, vp);
  }
  if (typeof media === 'object') {
    if (objMemo) {
      const hit = objMemo.get(media);
      const fp = mediaObjectFingerprint(media);
      if (hit && hit.vpKey === vpKey && hit.fp === fp) return hit.result;
      const result = matchesMediaObject(media, vp);
      objMemo.set(media, { vpKey, fp, result });
      return result;
    }
    return matchesMediaObject(media, vp);
  }
  return false;
}

export function matchesMedia(media, viewport) {
  if (media === null || media === undefined || media === '') return true;
  const vp = normalizeViewport(viewport);
  return matchesMediaResolved(media, vp, viewportMediaKey(vp), standaloneMediaStringMemo, standaloneMediaObjMemo);
}

function matchesMediaObject(media, vp) {
  const numField = (camel, kebab) => {
    const v = mediaFieldValue([media], camel, kebab);
    return v === undefined ? undefined : Number(v);
  };
  const minWidth = numField('minWidth', 'min-width');
  if (minWidth !== undefined && !(vp.width >= minWidth)) return false;
  const maxWidth = numField('maxWidth', 'max-width');
  if (maxWidth !== undefined && !(vp.width <= maxWidth)) return false;
  const minHeight = numField('minHeight', 'min-height');
  if (minHeight !== undefined && !(vp.height >= minHeight)) return false;
  const maxHeight = numField('maxHeight', 'max-height');
  if (maxHeight !== undefined && !(vp.height <= maxHeight)) return false;
  const width = numField('width', 'width');
  if (width !== undefined && vp.width !== width) return false;
  const height = numField('height', 'height');
  if (height !== undefined && vp.height !== height) return false;
  const motionWanted = mediaFieldValue([media], 'prefersReducedMotion', 'prefers-reduced-motion');
  if (motionWanted === undefined) {
    const reduced = mediaFieldValue([media], 'reducedMotion', 'reduced-motion');
    if (reduced !== undefined
      && normalizeReducedMotionValue(reduced) !== vp.prefersReducedMotion) return false;
  } else if (normalizeReducedMotionValue(motionWanted) !== vp.prefersReducedMotion) return false;
  const pointer = mediaFieldValue([media], 'pointer', 'pointer');
  if (pointer !== undefined && normalizePointerValue(pointer) !== vp.pointer) return false;
  const hover = mediaFieldValue([media], 'hover', 'hover');
  if (hover !== undefined && normalizeHoverValue(hover) !== vp.hover) return false;
  const anyPointer = mediaFieldValue([media], 'anyPointer', 'any-pointer');
  if (anyPointer !== undefined && normalizePointerValue(anyPointer) !== vp.anyPointer) return false;
  const anyHover = mediaFieldValue([media], 'anyHover', 'any-hover');
  if (anyHover !== undefined && normalizeHoverValue(anyHover) !== vp.anyHover) return false;
  const exact = mediaFieldValue([media], 'aspectRatio', 'aspect-ratio');
  if (exact !== undefined) {
    const want = parseAspectRatioValue(exact);
    if (want === null || vp.aspectRatio === null || !aspectRatioEquals(vp.aspectRatio, want)) return false;
  }
  const minAspect = mediaFieldValue([media], 'minAspectRatio', 'min-aspect-ratio');
  if (minAspect !== undefined) {
    const want = parseAspectRatioValue(minAspect);
    if (want === null || vp.aspectRatio === null || !(vp.aspectRatio >= want)) return false;
  }
  const maxAspect = mediaFieldValue([media], 'maxAspectRatio', 'max-aspect-ratio');
  if (maxAspect !== undefined) {
    const want = parseAspectRatioValue(maxAspect);
    if (want === null || vp.aspectRatio === null || !(vp.aspectRatio <= want)) return false;
  }
  return true;
}

const MEDIA_BARE_RE = /^\(\s*(prefers-reduced-motion|pointer|hover|any-pointer|any-hover)\s*\)$/;
const MEDIA_PREFERRED_RE = /^\(\s*prefers-reduced-motion\s*:\s*(reduce|no-preference)\s*\)$/;
const MEDIA_POINTER_RE = /^\(\s*(pointer|any-pointer)\s*:\s*(coarse|fine|none)\s*\)$/;
const MEDIA_HOVER_RE = /^\(\s*(hover|any-hover)\s*:\s*(hover|none)\s*\)$/;
const MEDIA_ASPECT_RE = /^\(\s*(min-aspect-ratio|max-aspect-ratio|aspect-ratio)\s*:\s*([0-9]*\.?[0-9]+\s*(?:\/\s*[0-9]*\.?[0-9]+)?)\s*\)$/;
const MEDIA_DIMENSION_RE = /^\(\s*(min-width|max-width|min-height|max-height|width|height)\s*:\s*([0-9]*\.?[0-9]+)(px)?\s*\)$/;

const MEDIA_EVAL_MEMO_LIMIT = 1024;
const MEDIA_PARSE_MEMO_LIMIT = 512;
const matchMediaGroupMemo = new Map();
const mediaGroupParseMemo = new Map();

function matchMediaGroup(group, vp) {
  const key = `${viewportMediaKey(vp)}|${group}`;
  const hit = matchMediaGroupMemo.get(key);
  if (hit !== undefined) return hit;
  const terms = parseMediaGroup(group);
  const result = terms !== null && evaluateMediaGroupTerms(terms, vp);
  if (matchMediaGroupMemo.size >= MEDIA_EVAL_MEMO_LIMIT) matchMediaGroupMemo.clear();
  matchMediaGroupMemo.set(key, result);
  return result;
}

// M619: media-query grammar parsing is pure and independent of the viewport;
// parse each comma group once into a typed term list (null = unmatchable) on a
// bounded map keyed by the raw group string, then evaluate terms per viewport.
function parseMediaGroup(group) {
  const hit = mediaGroupParseMemo.get(group);
  if (hit !== undefined) return hit;
  const parsed = parseMediaGroupUncached(group);
  if (mediaGroupParseMemo.size >= MEDIA_PARSE_MEMO_LIMIT) mediaGroupParseMemo.clear();
  mediaGroupParseMemo.set(group, parsed);
  return parsed;
}

function parseMediaGroupUncached(group) {
  const trimmed = group.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/\s+and\s+/i);
  const terms = [];
  for (const part of parts) {
    const p = part.trim().toLowerCase();
    if (!p) return null;
    if (p === 'all' || p === 'screen' || p === 'only screen') continue;
    const bare = MEDIA_BARE_RE.exec(p);
    if (bare) {
      terms.push({ kind: 'bare', feature: bare[1] });
      continue;
    }
    const motionValued = MEDIA_PREFERRED_RE.exec(p);
    if (motionValued) {
      terms.push({ kind: 'motion', value: motionValued[1] });
      continue;
    }
    const pointerValued = MEDIA_POINTER_RE.exec(p);
    if (pointerValued) {
      terms.push({ kind: 'pointer', feature: pointerValued[1], value: pointerValued[2] });
      continue;
    }
    const hoverValued = MEDIA_HOVER_RE.exec(p);
    if (hoverValued) {
      terms.push({ kind: 'hover', feature: hoverValued[1], value: hoverValued[2] });
      continue;
    }
    const aspectValued = MEDIA_ASPECT_RE.exec(p);
    if (aspectValued) {
      const target = parseAspectRatioValue(aspectValued[2]);
      if (target === null) return null;
      terms.push({ kind: 'aspect', feature: aspectValued[1], target });
      continue;
    }
    const m = MEDIA_DIMENSION_RE.exec(p);
    if (!m) return null;
    terms.push({ kind: 'dim', feature: m[1], value: parseFloat(m[2]) });
  }
  return terms;
}

function evaluateMediaGroupTerms(terms, vp) {
  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i];
    switch (term.kind) {
      case 'bare':
        if (term.feature === 'prefers-reduced-motion') {
          if (vp.prefersReducedMotion !== 'reduce') return false;
        } else if (term.feature === 'pointer') {
          if (vp.pointer === 'none') return false;
        } else if (term.feature === 'any-pointer') {
          if (vp.anyPointer === 'none') return false;
        } else if (term.feature === 'hover') {
          if (vp.hover === 'none') return false;
        } else if (term.feature === 'any-hover') {
          if (vp.anyHover === 'none') return false;
        }
        break;
      case 'motion':
        if (vp.prefersReducedMotion !== term.value) return false;
        break;
      case 'pointer':
        if ((term.feature === 'pointer' ? vp.pointer : vp.anyPointer) !== term.value) return false;
        break;
      case 'hover':
        if ((term.feature === 'hover' ? vp.hover : vp.anyHover) !== term.value) return false;
        break;
      case 'aspect':
        if (vp.aspectRatio === null) return false;
        if (term.feature === 'aspect-ratio') {
          if (!aspectRatioEquals(vp.aspectRatio, term.target)) return false;
        } else if (term.feature === 'min-aspect-ratio') {
          if (!(vp.aspectRatio >= term.target)) return false;
        } else if (!(vp.aspectRatio <= term.target)) return false;
        break;
      case 'dim':
        switch (term.feature) {
          case 'min-width':
            if (!(vp.width >= term.value)) return false;
            break;
          case 'max-width':
            if (!(vp.width <= term.value)) return false;
            break;
          case 'min-height':
            if (!(vp.height >= term.value)) return false;
            break;
          case 'max-height':
            if (!(vp.height <= term.value)) return false;
            break;
          case 'width':
            if (vp.width !== term.value) return false;
            break;
          case 'height':
            if (vp.height !== term.value) return false;
            break;
          default:
            return false;
        }
        break;
      default:
        return false;
    }
  }
  return true;
}

// Module-internal named exports for the style resolver (shares the
// normalized viewport object, its media cache key, object-media fingerprints,
// and uncached-memo media evaluation). Not public entry points of this leaf.
export {
  mediaObjectFingerprint,
  matchesMediaResolved,
  normalizeViewport,
  viewportMediaKey,
};
