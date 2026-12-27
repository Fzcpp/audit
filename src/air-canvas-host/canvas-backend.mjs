// Host 2D canvas backend implementing the air-vnode canvasBackend hook contract:
//   { getContext(canvasEl, kind, attrs), toDataURL(canvasEl, type, quality) }
// plus presenter-facing helpers (getHostCanvas / getDirtyVersion / markDirty / release / getStats).
//
// Pure JS, zero Node imports, zero bare DOM globals: host canvases come from the injected
// createHostCanvas(width, height, element) factory (or injected env / options.offscreenCanvasCtor /
// options.documentRef). The 2D context is cached once per element; repeated getContext calls sync
// element width/height attributes onto the host canvas and mark it dirty when dimensions change.
//
// Synchronous toDataURL support (M559): an OffscreenCanvas backing has no synchronous
// toDataURL, so factory resolution prefers a real host canvas element when the injected
// env exposes a document-like createElement (env.realDocument / env.document /
// env.documentRef or options.documentRef) or an explicit createRealCanvas factory; the
// OffscreenCanvas ctor and host createCanvas remain fallbacks. When a drawing already
// landed on an OffscreenCanvas backing without toDataURL, toDataURL() copies pixels into
// a lazily created real backing (via getImageData / putImageData, or drawImage when
// getImageData is absent) and encodes there instead of failing. Only when neither the
// backing nor any real-canvas factory can encode does toDataURL throw the structured
// TO_DATA_URL_UNSUPPORTED error. options.preferOffscreen === true restores the legacy
// OffscreenCanvas-first ordering; options.createRealCanvas(width, height, element)
// supplies the real-canvas factory directly.
//
// Sizing contract (M582):
// - Backing size always follows the element width/height attributes (or reflected
//   properties), never CSS layout size. Explicit 0 clamps to a 1px backing; each such
//   clamp is counted in the zeroClampedSyncs stat so 1x1 degeneration is observable.
// - getDirtyVersion(element) syncs the tracked size before answering, so an
//   attribute-only resize bumps the version exactly once even without an intervening
//   getContext/toDataURL/syncElement call; repeated reads are idempotent. The sync
//   compares against the record's last-synced dimensions as well as the backing, so
//   a resize of an adopted host canvas (where the element mutation already resized
//   the backing) is observed too. WebGL2
//   passthrough records are exempt: a version read never resizes their (possibly
//   shared) GL canvas, whose drawing buffer WebGL owns.
// - options.adoptHostCanvasElement === true lets a real host canvas passed as the
//   element be adopted as its own backing (browser HTMLCanvasElement and
//   WeChat-style host canvases alike; no factory mint, no FACTORY_MISSING).
//   Air-vnode VElement canvases are detected specifically (an `_attrs` Map or a
//   VirtualDocument ownerDocument) and are never adopted; they keep the
//   factory-minted backing. Default off: adoption never happens.
// - options.wrapContexts === false returns the raw 2D context: mutations through it
//   do not advance getDirtyVersion, so version-based presenters must keep wrapping.
// - Attribute parsing (M601, resolving the M582 G4 deferral) mirrors the air-vnode
//   unsigned-long reflection: leading whitespace is skipped and the leading digit
//   run is taken, so "42px" reads 42 and "1e3" reads 1 (not 1000); an attribute
//   with no leading digit falls through to the reflected property, then the
//   300/150 default. Canonical integer attributes parse exactly as before.
//   Property reads keep numeric coercion (finite, >= 0, floored).
// - options.maxCanvasSize (M601, resolving the M582 G8 deferral) is an opt-in
//   per-axis cap: when set, minting/adopting/resizing beyond it throws the
//   structured SIZE_EXCEEDED error before any allocation, leaving the previous
//   size and dirty version untouched. Unset (default) means no cap.
// - getDirtyVersion never throws for a failed sync-on-read (M601): a throwing
//   backing setter returns the last known version; syncElement/getContext keep
//   the structured SIZE_SYNC_FAILED throw.
// - Record lookups (M795, extended M860): markDirty / release / syncElement /
//   getDirtyVersion / getHostCanvas / getContext resolve the same aliases the
//   upload/readback paths already accepted — the record's element, its minted
//   host canvas, a `{ __raw }` wrapper of either, or a wrapper naming one via
//   any backing field (`{ canvas }` / `{ element }` / `{ canvasEl }` /
//   `{ mainCanvas }` / `{ elementOrCanvas }` / `{ canvasElement }` /
//   `{ source }` / `{ hostCanvas }` / `{ backing }`). Direct element/host hits
//   win first; a wrapper around an unknown element is canonicalized to that
//   element so getContext never mints a second record/backing for the same
//   canvas. syncElement through a host-canvas alias syncs from the record's
//   element attributes exactly like syncElement(element).
// - Shared raw-context wrappers (M645): when two backends wrap the same raw 2D
//   context, the wrapper fans dirty callbacks out to every live owner (M635)
//   and resolves drawImage/createPattern/putImageData sources through each
//   owner's resolver in registration order — the first resolver that recognizes
//   the source (returns a different value, advancing through VElement/__raw/
//   canvasRef unwrapping) wins. Owners unregister their dirty callback and
//   resolver when their record is released or their backend is disposed, so a
//   disposed/released first wrapper never mints, syncs, or resolves sources
//   through a dead backend. A resolver that throws propagates (as the
//   single-backend path already did); a still-live owner downstream of a
//   throwing resolver is not consulted for that call. Painting via the raw
//   context itself (__raw / getRawContext2D / wrapContexts:false) does not
//   advance any dirty version — that remains the documented opt-out above.
// - Wrapped-context fidelity (M911, opt-in via options.enhanceContext,
//   default off): a Proxy cannot fix host behaviors once the game already
//   holds a raw reference, nor synthesize capabilities the host lacks
//   (M657 pins undefined roundRect on a deficient host). With enhanceContext
//   the wrapper intercepts measureText (full TextMetrics synthesized from
//   the host width: actualBoundingBoxLeft/Right, fontBoundingBoxAscent/
//   Descent from the parsed font size, actualBoundingBoxAscent/Descent
//   estimated from the text code-unit histogram), fillText/strokeText
//   maxWidth forwarded verbatim (a capable host condenses natively; no
//   pre-scale shim is applied), getTransform/setTransform/resetTransform/
//   save/restore/translate/rotate/scale/transform through a tracked affine
//   matrix (getTransform returns a fresh DOMMatrix-shaped copy with real
//   inverse/multiply/translate/scale/rotate affine math, never the live
//   matrix), setLineDash/getLineDash/lineDashOffset through a tracked copy
//   (getLineDash returns a fresh array; host setLineDash is called before
//   the tracked copy commits, so a throwing/missing host never desyncs
//   tracked vs host state), drawImage 9-arg negative-dw/dh by swapping
//   source/dest rects before forwarding, and the numeric/string state
//   props globalAlpha, lineWidth, shadowBlur, shadowOffsetX/Y with spec
//   ignore rules plus globalCompositeOperation restricted to the spec 26
//   values (invalid writes ignored). Hostile getters/valueOf/toString on
//   the enhanced path degrade to NaN/'' and never throw. Host methods are
//   still called with the original args (transformed deltas only for the
//   drawImage swap) so a capable host renders identically; the intercepted
//   readbacks are owner-independent because transform/dash state lives on
//   the raw context, and when two backends share one raw context an
//   enhanceContext owner upgrades the shared tracking state (seeded from
//   the host) for every owner, surfaced truthfully via getStats().

import { CANVAS_HOST_ERROR_CODES as CODES, createCanvasHostError } from './errors.mjs';

export const CANVAS_DEFAULT_WIDTH = 300;
export const CANVAS_DEFAULT_HEIGHT = 150;

const CANVAS_TAGS = new Set(['canvas', '#canvas']);

const NON_PAINTING_CONTEXT_METHODS = new Set([
  'measureText', 'getImageData', 'createImageData', 'getLineDash', 'getTransform', 'isPointInPath', 'isPointInStroke',
  'getContextAttributes', 'isContextLost',
  'createLinearGradient', 'createRadialGradient', 'createConicGradient', 'createPattern',
  'save', 'restore', 'translate', 'rotate', 'scale', 'transform', 'setTransform', 'resetTransform',
  'beginPath', 'moveTo', 'lineTo', 'bezierCurveTo', 'quadraticCurveTo', 'arc', 'arcTo', 'ellipse',
  'rect', 'roundRect', 'closePath', 'clip', 'setLineDash',
]);

// Methods whose first argument is a canvas/image source that may arrive wrapped
// (a VElement canvas, or a wx-style { __raw } wrapper) and must reach the real
// host context unwrapped: drawImage(source, ...), createPattern(source, ...).
// putImageData(imagedata, dx, dy, ...) leads with its ImageData, so a wx-style
// wrapped ImageData is unwrapped there too (M616); its trailing dirty-rect
// numbers are never touched.
const SOURCE_FIRST_METHODS = new Set(['drawImage', 'createPattern', 'putImageData']);

const WRAPPED_CONTEXTS = new WeakMap();
const RAW_CONTEXTS = new WeakMap();
// Same intrinsic reference as the built-in function-to-string method, reached without a bare
// constructor global identifier so wx-ir-audit (no-new-function) does not flag this module.
const INTRINSIC_FUNCTION_TO_STRING = (function toStringIntrinsicRef() {}).toString;

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function unwrapSource(source) {
  if (isObjectLike(source) && source.__raw !== undefined && source.__raw !== null) {
    return source.__raw;
  }
  return source;
}

// Owners are { onMutate, resolveDrawSource } objects keyed by identity so a
// backend can unregister exactly its own registration on release/dispose
// (M645). Each backend creates one owner object per record and reuses it for
// every wrap of that record's context.
function registerWrappedOwner(context, owner) {
  const existing = WRAPPED_CONTEXTS.get(context);
  if (existing) {
    existing.owners.add(owner);
    // M911 P2-4: an enhanced owner registering on an already-wrapped
    // context upgrades the shared tracking state in place (seeded from the
    // host) so the one shared wrapper serves enhanced behavior for every
    // owner instead of silently staying a plain pass-through.
    if (owner && owner.enhance === true && existing.state.enhance !== true) {
      existing.state.enhance = true;
      seedEnhancedStateFromHost(existing.state, context);
    }
    return existing.wrapped;
  }
  const owners = new Set([owner]);
  const bound = new Map();
  // M911: transform/dash tracked state lives on the raw context (shared
  // across owners). Consulted whenever state.enhance is true, including
  // after a later enhanced owner upgrades a plain wrapper (P2-4).
  const state = {
    enhance: owner && owner.enhance === true,
    matrix: [1, 0, 0, 1, 0, 0],
    stack: [],
    dash: [],
    dashOffset: 0,
    alpha: 1,
    lineWidth: 1,
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    composite: 'source-over',
  };
  if (state.enhance) seedEnhancedStateFromHost(state, context);
  function callEnhanced(name, args) {
    const target = context;
    // Source resolution runs exactly like the generic bound path.
    let callArgs = args;
    if (SOURCE_FIRST_METHODS.has(name) && callArgs.length > 0) {
      let resolved = callArgs[0];
      for (const owner of owners) {
        if (typeof owner.resolveDrawSource !== 'function') continue;
        const next = owner.resolveDrawSource(resolved);
        if (next !== resolved) {
          resolved = next;
          break;
        }
      }
      callArgs = callArgs.slice();
      callArgs[0] = resolved;
    }
    // M911 P2-1: the enhanced path never throws. A missing host method or a
    // host call that throws (hostile arg coercion inside the host) degrades
    // to undefined with no dirty bump; tracked enhancements still apply.
    const fn = readStateProp(target, name);
    if (typeof fn !== 'function') return undefined;
    let result;
    try {
      result = Reflect.apply(fn, target, callArgs);
    } catch {
      return undefined;
    }
    const paint = !NON_PAINTING_CONTEXT_METHODS.has(name);
    if (paint) {
      for (const owner of owners) {
        try { owner.onMutate(); } catch { /* never throw on enhanced path */ }
      }
    }
    return result;
  }

  function enhancedMethod(name) {
    if (name === 'measureText') {
      return (...args) => {
        const host = callEnhanced(name, args);
        let hostWidth = NaN;
        try {
          hostWidth = host && typeof host.width === 'number' ? host.width : NaN;
        } catch {
          hostWidth = NaN;
        }
        for (const owner of owners) {
          if (typeof owner.onMeasureText === 'function') owner.onMeasureText();
        }
        const text = args.length > 0 ? args[0] : undefined;
        const font = readStateProp(context, 'font');
        return synthesizeTextMetrics(hostWidth, text, parseFontSizePx(font));
      };
    }
    if (name === 'getTransform') {
      return () => matrixToDOMMatrixLike(state.matrix.slice());
    }
    if (name === 'setTransform') {
      return (...args) => {
        let m = null;
        if (args.length >= 6) {
          const nums = args.slice(0, 6).map(safeNum);
          if (nums.every((n) => Number.isFinite(n))) m = nums;
        } else if (args.length === 1 && args[0] && typeof args[0] === 'object') {
          const o = args[0];
          // P2-1: each property read is guarded; a throwing getter degrades
          // to NaN so the whole setTransform is ignored, never thrown.
          const nums = ['a', 'b', 'c', 'd', 'e', 'f'].map((k) => safePropNum(o, k));
          if (nums.every((n) => Number.isFinite(n))) m = nums;
        }
        if (m) state.matrix = m;
        return callEnhanced(name, args);
      };
    }
    if (name === 'resetTransform') {
      return (...args) => {
        state.matrix = [1, 0, 0, 1, 0, 0];
        return callEnhanced(name, args);
      };
    }
    if (name === 'save') {
      return (...args) => {
        state.stack.push({
          matrix: state.matrix.slice(),
          dash: state.dash.slice(),
          dashOffset: state.dashOffset,
          alpha: state.alpha,
          lineWidth: state.lineWidth,
          shadowBlur: state.shadowBlur,
          shadowOffsetX: state.shadowOffsetX,
          shadowOffsetY: state.shadowOffsetY,
          composite: state.composite,
        });
        return callEnhanced(name, args);
      };
    }
    if (name === 'restore') {
      return (...args) => {
        const result = callEnhanced(name, args);
        const snap = state.stack.pop();
        if (snap) {
          state.matrix = snap.matrix;
          state.dash = snap.dash;
          state.dashOffset = snap.dashOffset;
          state.alpha = snap.alpha;
          state.lineWidth = snap.lineWidth;
          state.shadowBlur = snap.shadowBlur;
          state.shadowOffsetX = snap.shadowOffsetX;
          state.shadowOffsetY = snap.shadowOffsetY;
          state.composite = snap.composite;
        }
        return result;
      };
    }
    if (name === 'translate') {
      return (...args) => {
        const tx = safeNum(args[0]);
        const ty = safeNum(args[1]);
        if (Number.isFinite(tx) && Number.isFinite(ty)) {
          state.matrix = matrixMultiply(state.matrix, [1, 0, 0, 1, tx, ty]);
        }
        return callEnhanced(name, args);
      };
    }
    if (name === 'scale') {
      return (...args) => {
        const sx = safeNum(args[0]);
        const sy = safeNum(args[1]);
        if (Number.isFinite(sx) && Number.isFinite(sy)) {
          state.matrix = matrixMultiply(state.matrix, [sx, 0, 0, sy, 0, 0]);
        }
        return callEnhanced(name, args);
      };
    }
    if (name === 'rotate') {
      return (...args) => {
        const a = safeNum(args[0]);
        if (Number.isFinite(a)) {
          const c = Math.cos(a);
          const sn = Math.sin(a);
          state.matrix = matrixMultiply(state.matrix, [c, sn, -sn, c, 0, 0]);
        }
        return callEnhanced(name, args);
      };
    }
    if (name === 'transform') {
      return (...args) => {
        if (args.length >= 6) {
          const nums = args.slice(0, 6).map(safeNum);
          if (nums.every((n) => Number.isFinite(n))) {
            state.matrix = matrixMultiply(state.matrix, nums);
          }
        }
        return callEnhanced(name, args);
      };
    }
    if (name === 'setLineDash') {
      return (...args) => {
        const list = coerceDashList(args[0]);
        if (!dashListValid(list)) return undefined;
        // P2-1: call the host BEFORE committing the tracked copy, and only
        // when the host actually has setLineDash. A missing/throwing host
        // leaves tracked state untouched so the two never desync.
        const hostFn = readStateProp(context, 'setLineDash');
        if (typeof hostFn !== 'function') return undefined;
        try {
          Reflect.apply(hostFn, context, [list.slice()]);
        } catch {
          return undefined;
        }
        state.dash = list.slice();
        return undefined;
      };
    }
    if (name === 'getLineDash') {
      return () => state.dash.slice();
    }
    if (name === 'fillText' || name === 'strokeText') {
      return (...args) => {
        // Forward the original args verbatim; a capable host condenses
        // maxWidth natively (no pre-scale shim is applied — see header).
        // Zero/negative/NaN maxWidth is a spec no-op: the call still
        // paints with the full string (host decides).
        return callEnhanced(name, args);
      };
    }
    if (name === 'drawImage') {
      return (...args) => {
        const swapped = swapNegativeDrawImage(args);
        return callEnhanced(name, swapped || args);
      };
    }
    return null;
  }
  const wrapped = new Proxy(context, {
    get(target, prop) {
      if (prop === '__raw') return target;
      if (prop === '__unwrappedContext') return target;
      if (prop === '__isAirCanvasContextWrapper') return true;
      // P2-4: consult state.enhance live so an upgraded share (enhanced
      // owner registering second) routes through enhanced behavior.
      if (state.enhance && NUMERIC_STATE_PROPS.has(prop)) {
        const cur = readStateProp(target, prop);
        if (prop === 'globalAlpha') return state.alpha;
        if (prop === 'lineDashOffset') return state.dashOffset;
        if (typeof cur === 'number' && Number.isFinite(cur)) return cur;
        if (cur === undefined) return prop === 'lineWidth' ? state.lineWidth : state[prop];
        return cur;
      }
      if (state.enhance && prop === 'globalCompositeOperation') {
        const cur = readStateProp(target, prop);
        return typeof cur === 'string' && VALID_COMPOSITE_OPS.has(cur) ? cur : state.composite;
      }
      const value = readStateProp(target, prop);
      if (typeof value !== 'function') return value;
      if (state.enhance) {
        const intercepted = enhancedMethod(name0(prop));
        if (intercepted) return intercepted;
      }
      if (!bound.has(prop)) {
        const name = String(prop);
        const paint = !NON_PAINTING_CONTEXT_METHODS.has(name);
        bound.set(prop, (...args) => {
          if (SOURCE_FIRST_METHODS.has(name) && args.length > 0) {
            // Each owner resolver fully unwraps (VElement/__raw/canvasRef
            // chains) or returns the source unchanged when it does not know
            // it. The first resolver that changes the value wins; a resolver
            // that throws propagates to the caller unchanged.
            let resolved = args[0];
            for (const owner of owners) {
              if (typeof owner.resolveDrawSource !== 'function') continue;
              const next = owner.resolveDrawSource(resolved);
              if (next !== resolved) {
                resolved = next;
                break;
              }
            }
            args[0] = resolved;
          }
          const result = Reflect.apply(target[prop], target, args);
          // Bump dirty only after the host call succeeds: a throwing paint or a
          // throwing source resolver must not advance the version (M694).
          if (paint) {
            for (const owner of owners) owner.onMutate();
          }
          return result;
        });
      }
      return bound.get(prop);
    },
    set(target, prop, value) {
      if (state.enhance && NUMERIC_STATE_PROPS.has(prop)) {
        const n = safeNum(value);
        if (!Number.isFinite(n)) return true;
        if (prop === 'globalAlpha') {
          if (n < 0 || n > 1) return true;
          state.alpha = n;
        } else if (prop === 'lineWidth') {
          if (n < 0) return true;
          state.lineWidth = n;
        } else if (prop === 'shadowBlur') {
          if (n < 0) return true;
          state.shadowBlur = n;
        } else if (prop === 'shadowOffsetX') {
          state.shadowOffsetX = n;
        } else if (prop === 'shadowOffsetY') {
          state.shadowOffsetY = n;
        } else if (prop === 'lineDashOffset') {
          state.dashOffset = n;
        }
        try { target[prop] = n; } catch { /* tracked value still answers */ }
        return true;
      }
      if (state.enhance && prop === 'globalCompositeOperation') {
        if (typeof value !== 'string' || !VALID_COMPOSITE_OPS.has(value)) return true;
        state.composite = value;
        try { target[prop] = value; } catch { /* tracked value still answers */ }
        return true;
      }
      target[prop] = value;
      return true;
    },
  });
  WRAPPED_CONTEXTS.set(context, { wrapped, owners, state });
  RAW_CONTEXTS.set(wrapped, context);
  return wrapped;
}

function name0(prop) {
  return typeof prop === 'string' ? prop : String(prop);
}

function unregisterWrappedOwner(context, owner) {
  if (!isObjectLike(context) || !owner) return;
  const existing = WRAPPED_CONTEXTS.get(context);
  if (!existing) return;
  existing.owners.delete(owner);
}


// ---- M911 wrapped-context fidelity helpers (enhanceContext only) ----
// Pure number coercion mirroring WebIDL double conversion for the state
// props and method args below: Number(), with throwing valueOf/getters
// collapsing to NaN (callers then apply the spec ignore/zero rules).
function safeNum(value) {
  try {
    return Number(value);
  } catch {
    return NaN;
  }
}

// Guarded property read + numeric coercion (P2-1): a throwing getter
// degrades to NaN so matrix-shaped inputs never throw through the wrapper.
function safePropNum(obj, key) {
  try {
    return safeNum(obj[key]);
  } catch {
    return NaN;
  }
}

// Guarded indexed read (P2-1): a throwing index getter degrades to NaN.
function safeIndexNum(input, index) {
  try {
    return safeNum(input[index]);
  } catch {
    return NaN;
  }
}

// Seed tracked enhanced state from the host context (P2-4 upgrade and
// first enhanced wrap). All reads guarded; invalid host values fall back
// to spec defaults. Matrix and dash cannot be read back from a plain host,
// so they start at identity/[] unless the host exposes a readable matrix.
function seedEnhancedStateFromHost(state, context) {
  const num = (prop, fallback) => {
    const v = safePropNum(context, prop);
    return Number.isFinite(v) ? v : fallback;
  };
  const alpha = num('globalAlpha', 1);
  state.alpha = alpha >= 0 && alpha <= 1 ? alpha : 1;
  const lw = num('lineWidth', 1);
  state.lineWidth = lw >= 0 ? lw : 1;
  const sb = num('shadowBlur', 0);
  state.shadowBlur = sb >= 0 ? sb : 0;
  state.shadowOffsetX = num('shadowOffsetX', 0);
  state.shadowOffsetY = num('shadowOffsetY', 0);
  state.dashOffset = num('lineDashOffset', 0);
  const comp = readStateProp(context, 'globalCompositeOperation');
  state.composite = typeof comp === 'string' && VALID_COMPOSITE_OPS.has(comp) ? comp : 'source-over';
  // Best-effort dash seed via host getLineDash (guarded; copy-isolated).
  try {
    const fn = readStateProp(context, 'getLineDash');
    if (typeof fn === 'function') {
      const list = fn.call(context);
      const coerced = coerceDashList(list);
      if (dashListValid(coerced)) state.dash = coerced.slice();
    }
  } catch { /* keep [] */ }
  // Best-effort matrix seed via host getTransform (guarded). Hosts without
  // getTransform (or returning non-matrix shapes) keep identity.
  try {
    const fn = readStateProp(context, 'getTransform');
    if (typeof fn === 'function') {
      const t = fn.call(context);
      if (t && typeof t === 'object') {
        const nums = ['a', 'b', 'c', 'd', 'e', 'f'].map((k) => safePropNum(t, k));
        if (nums.every((n) => Number.isFinite(n))) state.matrix = nums;
      }
    }
  } catch { /* keep identity */ }
  state.stack.length = 0;
}

const VALID_COMPOSITE_OPS = new Set([
  'source-over', 'source-in', 'source-out', 'source-atop', 'destination-over',
  'destination-in', 'destination-out', 'destination-atop', 'lighter', 'copy',
  'xor', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge',
  'color-burn', 'hard-light', 'soft-light', 'difference', 'exclusion', 'hue',
  'saturation', 'color', 'luminosity',
]);

const NUMERIC_STATE_PROPS = new Set([
  'globalAlpha', 'lineWidth', 'shadowBlur', 'shadowOffsetX', 'shadowOffsetY', 'lineDashOffset',
]);

function isIdentityMatrix(m) {
  return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
}

function matrixMultiply(m1, m2) {
  const [a1, b1, c1, d1, e1, f1] = m1;
  const [a2, b2, c2, d2, e2, f2] = m2;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

function readStateProp(target, prop) {
  try {
    return target[prop];
  } catch {
    return undefined;
  }
}

// Parse a multiply() argument: DOMMatrix-like object ({a..f}) or 6 numbers.
// Returns a fresh [a,b,c,d,e,f] copy, or null when the shape is unusable.
function matrixArgToArray(arg) {
  if (arg && typeof arg === 'object') {
    const nums = ['a', 'b', 'c', 'd', 'e', 'f'].map((k) => safePropNum(arg, k));
    return nums.every((n) => Number.isFinite(n)) ? nums : null;
  }
  return null;
}

function matrixArgsToArray(args) {
  if (args.length >= 6) {
    const nums = args.slice(0, 6).map(safeNum);
    return nums.every((n) => Number.isFinite(n)) ? nums : null;
  }
  if (args.length === 1) return matrixArgToArray(args[0]);
  return null;
}

function invertMatrix2D(m) {
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c;
  if (det === 0 || !Number.isFinite(det)) return [NaN, NaN, NaN, NaN, NaN, NaN];
  return [
    d / det,
    -b / det,
    -c / det,
    a / det,
    (c * f - d * e) / det,
    (b * e - a * f) / det,
  ];
}

// DOMMatrix-shaped plain-object readback with REAL 2D affine composition
// (P2-3). A fresh object per call: callers may mutate it freely without
// touching the tracked matrix (spec isolation). Methods follow DOMMatrix
// post-multiply semantics: this.multiply(other) === this * other (other
// applied first to points); translate/scale/rotate(X) === this * X.
// inverse() of a singular matrix yields NaN components (documented subset
// of the DOMMatrix convention; never throws).
function matrixToDOMMatrixLike(m) {
  const self = m.slice();
  return {
    a: self[0], b: self[1], c: self[2], d: self[3], e: self[4], f: self[5],
    m11: self[0], m12: self[1], m13: 0, m14: 0,
    m21: self[2], m22: self[3], m23: 0, m24: 0,
    m31: 0, m32: 0, m33: 1, m34: 0,
    m41: self[4], m42: self[5], m43: 0, m44: 1,
    is2D: true,
    isIdentity: isIdentityMatrix(self),
    inverse() { return matrixToDOMMatrixLike(invertMatrix2D(self)); },
    multiply(...args) {
      const other = matrixArgsToArray(args);
      if (!other) {
        // Invalid operand: DOMMatrix throws TypeError; the enhanced path
        // never throws, so return an unmodified copy.
        return matrixToDOMMatrixLike(self);
      }
      return matrixToDOMMatrixLike(matrixMultiply(self, other));
    },
    translate(...args) {
      const tx = args.length > 0 ? safeNum(args[0]) : NaN;
      const ty = args.length > 1 ? safeNum(args[1]) : 0;
      if (!Number.isFinite(tx) || !Number.isFinite(ty)) return matrixToDOMMatrixLike(self);
      return matrixToDOMMatrixLike(matrixMultiply(self, [1, 0, 0, 1, tx, ty]));
    },
    scale(...args) {
      const sx = args.length > 0 ? safeNum(args[0]) : NaN;
      const sy = args.length > 1 ? safeNum(args[1]) : sx;
      if (!Number.isFinite(sx) || !Number.isFinite(sy)) return matrixToDOMMatrixLike(self);
      return matrixToDOMMatrixLike(matrixMultiply(self, [sx, 0, 0, sy, 0, 0]));
    },
    rotate(...args) {
      const deg = args.length > 0 ? safeNum(args[0]) : NaN;
      if (!Number.isFinite(deg)) return matrixToDOMMatrixLike(self);
      const rad = (deg * Math.PI) / 180;
      const c = Math.cos(rad);
      const sn = Math.sin(rad);
      return matrixToDOMMatrixLike(matrixMultiply(self, [c, sn, -sn, c, 0, 0]));
    },
    toString() {
      return `matrix(${self[0]}, ${self[1]}, ${self[2]}, ${self[3]}, ${self[4]}, ${self[5]})`;
    },
    toJSON() {
      return {
        a: self[0], b: self[1], c: self[2], d: self[3], e: self[4], f: self[5],
        m11: self[0], m12: self[1], m13: 0, m14: 0,
        m21: self[2], m22: self[3], m23: 0, m24: 0,
        m31: 0, m32: 0, m33: 1, m34: 0,
        m41: self[4], m42: self[5], m43: 0, m44: 1,
        is2D: true, isIdentity: isIdentityMatrix(self),
      };
    },
  };
}

function parseFontSizePx(font) {
  if (typeof font !== 'string') return 10;
  const m = /(\d+(?:\.\d+)?)px/.exec(font);
  if (!m) return 10;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : 10;
}

// Full TextMetrics from the host width plus font-size-derived boxes.
// actualBoundingBox* is estimated from the text code-unit histogram:
// full-height glyphs (caps/digits/CJK-class) reach ~0.72em above the
// baseline, ascenders ~0.72em, x-height letters ~0.5em, descenders
// (g/j/p/q/y/comma) ~0.21em below. Empty text reports zero actual boxes
// while fontBoundingBox* stays font-derived, per spec.
function synthesizeTextMetrics(hostWidth, text, fontSize) {
  const width = Number.isFinite(hostWidth) && hostWidth >= 0 ? hostWidth : 0;
  // P2-1: a throwing toString()/valueOf degrades to '' (empty metrics),
  // never a throw through the enhanced path.
  let str = '';
  if (text !== undefined && text !== null) {
    try {
      str = String(text);
    } catch {
      str = '';
    }
  }
  const ascent0 = 0.72 * fontSize;
  const descent0 = 0.21 * fontSize;
  let actualAscent = 0;
  let actualDescent = 0;
  if (str.length > 0) {
    let hasFull = false;
    let hasX = false;
    let hasDesc = false;
    for (let i = 0; i < str.length; i += 1) {
      const ch = str[i];
      const code = str.charCodeAt(i);
      if ((code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code >= 0x2e80) hasFull = true;
      if (code >= 97 && code <= 122) hasX = true;
      if (ch === 'g' || ch === 'j' || ch === 'p' || ch === 'q' || ch === 'y' || ch === ',') hasDesc = true;
    }
    actualAscent = hasFull ? ascent0 : hasX ? 0.5 * fontSize : ascent0;
    actualDescent = hasDesc ? descent0 : 0;
  }
  return {
    width,
    actualBoundingBoxLeft: 0,
    actualBoundingBoxRight: width,
    fontBoundingBoxAscent: ascent0,
    fontBoundingBoxDescent: descent0,
    actualBoundingBoxAscent: actualAscent,
    actualBoundingBoxDescent: actualDescent,
  };
}

// WebIDL sequence<unrestricted double> conversion for setLineDash:
// copy elements, negative or NaN throws IndexSizeError per spec; the
// wrapper collapses any throw to the documented form (no dash change).
function coerceDashList(input) {
  if (input === undefined || input === null) return null;
  if (!Array.isArray(input)) {
    try {
      const len = input.length;
      if (typeof len !== 'number' || !Number.isFinite(len) || len < 0 || len > 100000) return null;
      const out = [];
      for (let i = 0; i < Math.floor(len); i += 1) out.push(safeIndexNum(input, i));
      return out;
    } catch {
      return null;
    }
  }
  const out = [];
  // P2-1: input.length / input[i] may be throwing getters (hostile array);
  // every read is guarded and degrades to NaN (then dashListValid rejects).
  let len = 0;
  try {
    len = input.length;
  } catch {
    return null;
  }
  if (typeof len !== 'number' || !Number.isFinite(len) || len < 0) return null;
  for (let i = 0; i < Math.floor(len); i += 1) out.push(safeIndexNum(input, i));
  return out;
}

function dashListValid(list) {
  if (list === null) return false;
  for (let i = 0; i < list.length; i += 1) {
    const v = list[i];
    if (!Number.isFinite(v) || v < 0) return false;
  }
  return true;
}

// 9-arg drawImage negative-size swap. Returns null when no swap applies
// (non-9-arg form, non-numeric rect, or the spec zero-size no-op case
// dw === 0 || dh === 0, which stays forwarded verbatim).
function swapNegativeDrawImage(args) {
  if (args.length !== 9) return null;
  const sx = safeNum(args[1]);
  const sy = safeNum(args[2]);
  const sw = safeNum(args[3]);
  const sh = safeNum(args[4]);
  const dx = safeNum(args[5]);
  const dy = safeNum(args[6]);
  const dw = safeNum(args[7]);
  const dh = safeNum(args[8]);
  if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sw) || !Number.isFinite(sh)
    || !Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dw) || !Number.isFinite(dh)) return null;
  if (dw === 0 || dh === 0 || sw === 0 || sh === 0) return null;
  if (dw >= 0 && dh >= 0 && sw >= 0 && sh >= 0) return null;
  const ndw = Math.abs(dw);
  const ndh = Math.abs(dh);
  const nsw = Math.abs(sw);
  const nsh = Math.abs(sh);
  const ndx = dw < 0 ? dx + dw : dx;
  const ndy = dh < 0 ? dy + dh : dy;
  const nsx = sw < 0 ? sx + sw : sx;
  const nsy = sh < 0 ? sy + sh : sy;
  return [args[0], nsx, nsy, nsw, nsh, ndx, ndy, ndw, ndh];
}

function readAttrRaw(element, name) {
  if (!element || typeof element !== 'object') return undefined;
  if (typeof element.getAttribute === 'function') {
    const v = element.getAttribute(name);
    if (v !== null && v !== undefined) return v;
  }
  if (element.attributes) {
    const attrs = element.attributes;
    if (typeof attrs.get === 'function') {
      const v = attrs.get(name);
      if (v !== undefined) return v;
    } else if (typeof attrs === 'object' && attrs[name] !== undefined) {
      return attrs[name];
    }
  }
  if (element.attrs && typeof element.attrs === 'object' && element.attrs[name] !== undefined) {
    return element.attrs[name];
  }
  return undefined;
}

function readDimension(element, prop) {
  let attrRaw;
  let propRaw;
  try {
    attrRaw = readAttrRaw(element, prop);
  } catch {
    attrRaw = undefined;
  }
  try {
    propRaw = element ? element[prop] : undefined;
  } catch {
    propRaw = undefined;
  }

  const fallback = prop === 'width' ? CANVAS_DEFAULT_WIDTH : CANVAS_DEFAULT_HEIGHT;
  // Attribute is the primary source of truth when it carries a leading digit
  // run (mirrors the air-vnode unsigned-long reflection in nodes.mjs:
  // leading whitespace skipped, digit run parsed, trailing junk ignored, so
  // "42px" reads 42 and "1e3" reads 1 rather than Number()'s 1000). Explicit
  // "0" still parses to 0 and clamps to a 1px backing downstream.
  if (attrRaw !== undefined && attrRaw !== null && attrRaw !== '') {
    const m = /^\s*(\d+)/.exec(String(attrRaw));
    if (m) {
      const attrNum = Number(m[1]);
      if (Number.isFinite(attrNum) && attrNum >= 0) return Math.floor(attrNum);
    }
  }
  if (propRaw !== undefined && propRaw !== null && propRaw !== '') {
    const propNum = Number(propRaw);
    if (Number.isFinite(propNum) && propNum >= 0) return Math.floor(propNum);
  }
  return fallback;
}

function readBackingDimension(canvas, prop) {
  const value = Number(canvas[prop]);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : -1;
}

function looksLikeCanvasElement(value) {
  if (!isObjectLike(value)) return false;
  if (typeof value.tagName === 'string' && CANVAS_TAGS.has(value.tagName.toLowerCase())) return true;
  if (typeof value.localName === 'string' && CANVAS_TAGS.has(value.localName.toLowerCase())) return true;
  if (typeof value.nodeName === 'string' && CANVAS_TAGS.has(value.nodeName.toLowerCase())) return true;
  return false;
}

function isHostCanvasLike(value) {
  return isObjectLike(value) && typeof value.getContext === 'function';
}

// Air-vnode VElement detection for the adoption branch only. Real host canvases
// must NOT match: a browser HTMLCanvasElement carries ownerDocument +
// getAttribute but its document has no `_canvasBackend` slot, and a WeChat-style
// host canvas has neither ownerDocument nor getAttribute. A VElement always has
// an `_attrs` Map (createVirtualCanvasElement mimics the same shape) and, once
// attached to a VirtualDocument, an ownerDocument holding `_canvasBackend`.
function isAirVnodeElementLike(value) {
  if (!isObjectLike(value)) return false;
  if (value.__airHostCanvas === true) return false;
  if (value._attrs && typeof value._attrs.get === 'function') return true;
  if (value.attributes && typeof value.attributes.get === 'function') return true;
  let doc = null;
  try {
    doc = value.ownerDocument;
  } catch {
    return false;
  }
  return !!doc && typeof doc === 'object' && '_canvasBackend' in doc;
}

function isVirtualElementLike(value) {
  if (!isObjectLike(value)) return false;
  if (value.__airHostCanvas === true || value.__isFakeHostCanvas === true) return false;
  if (value._attrs && typeof value._attrs.get === 'function') return true;
  if (value.attributes && typeof value.attributes.get === 'function') return true;
  if (value.ownerDocument && typeof value.getAttribute === 'function') return true;
  if (typeof value.getAttribute === 'function' && typeof value.setAttribute === 'function') {
    const fnSrc = typeof value.getContext === 'function' ? INTRINSIC_FUNCTION_TO_STRING.call(value.getContext) : '';
    if (fnSrc.includes('[native code]')) return false;
    return true;
  }
  return looksLikeCanvasElement(value) && typeof value.getAttribute !== 'function';
}

function readAttrsMapLike(element) {
  if (!element || typeof element !== 'object') return null;
  if (element._attrs && typeof element._attrs === 'object') return element._attrs;
  if (element.attributes && typeof element.attributes.get === 'function') return element.attributes;
  if (element.attributes && typeof element.attributes === 'object') return element.attributes;
  return null;
}

function makeDocumentCanvasFactory(doc) {
  return (w, h) => {
    const c = doc.createElement('canvas');
    if (c && typeof c === 'object') {
      c.width = w;
      c.height = h;
    }
    return c;
  };
}

function makeCtorFactory(Ctor) {
  return (w, h) => new Ctor(w, h);
}

function resolveFactoryFromEnv(env, opts = {}) {
  const e = env && typeof env === 'object' ? env : null;
  if (typeof opts.createHostCanvas === 'function') {
    return opts.createHostCanvas;
  }
  if (e && typeof e.createHostCanvas === 'function') {
    return (w, h, el) => e.createHostCanvas(w, h, el);
  }

  // Real-canvas factories (synchronous toDataURL): the options and env forms of
  // the same factory kind share one priority tier (options first), followed by
  // env.createCanvas and finally a document-like createElement (env first).
  const realFactory =
    (typeof opts.createRealCanvas === 'function' ? (w, h, el) => opts.createRealCanvas(w, h, el) : null)
    || (e && typeof e.createRealCanvas === 'function' ? (w, h, el) => e.createRealCanvas(w, h, el) : null)
    || (e && typeof e.createCanvas === 'function' ? (w, h, el) => e.createCanvas(w, h, el) : null);
  const doc = (e ? (e.realDocument || e.document || e.documentRef) : null) || opts.documentRef;
  const documentFactory = doc && typeof doc.createElement === 'function'
    ? makeDocumentCanvasFactory(doc)
    : null;

  // Offscreen factories: options and env forms share one tier (options first).
  const OffscreenCtor = (opts.offscreenCanvasCtor && typeof opts.offscreenCanvasCtor === 'function'
      ? opts.offscreenCanvasCtor
      : null)
    || (e ? e.OffscreenCanvas : null)
    || (e && e.globalThis && typeof e.globalThis.OffscreenCanvas === 'function' ? e.globalThis.OffscreenCanvas : null);
  const offscreenFactory =
    (typeof opts.offscreenCanvasCtor === 'function' ? makeCtorFactory(opts.offscreenCanvasCtor) : null)
    || (e && typeof e.offscreenCanvasFactory === 'function' ? (w, h) => e.offscreenCanvasFactory(w, h) : null)
    || (typeof OffscreenCtor === 'function' ? makeCtorFactory(OffscreenCtor) : null);

  const host = e ? (e.host || e.platform || e.wx) : null;
  const hostCanvasFactory = host && typeof host.createCanvas === 'function'
    ? (w, h, el) => host.createCanvas(w, h, el)
    : null;
  const hostOffscreenFactory = host && typeof host === 'object' && host !== null
    && typeof host.createOffscreenCanvas === 'function'
    ? (w, h) => host.createOffscreenCanvas({ type: '2d', width: w, height: h })
    : null;

  if (opts.preferOffscreen === true) {
    // Legacy ordering: Offscreen first when one exists, but preferring it must
    // never disable the other factories — with only a real-canvas factory
    // available, that factory is still used instead of FACTORY_MISSING.
    return offscreenFactory || realFactory || documentFactory || hostCanvasFactory || hostOffscreenFactory;
  }
  return realFactory || documentFactory || offscreenFactory || hostCanvasFactory || hostOffscreenFactory;
}

// Resolve a factory that can mint a real canvas element (synchronous toDataURL) from
// the injected options/env, or null when the host only offers OffscreenCanvas-shaped
// factories. Used as the toDataURL encode fallback when the drawing backing itself
// has no synchronous encoder.
function resolveRealCanvasFactory(opts, env) {
  if (typeof opts.createRealCanvas === 'function') {
    return (w, h, el) => opts.createRealCanvas(w, h, el);
  }
  if (env && typeof env.createRealCanvas === 'function') {
    return (w, h, el) => env.createRealCanvas(w, h, el);
  }
  const doc = (env && (env.realDocument || env.document || env.documentRef))
    || (opts.documentRef && typeof opts.documentRef.createElement === 'function' ? opts.documentRef : null);
  if (doc && typeof doc.createElement === 'function') {
    return makeDocumentCanvasFactory(doc);
  }
  if (env && typeof env.createCanvas === 'function') {
    return (w, h, el) => env.createCanvas(w, h, el);
  }
  return null;
}

function resolveWebGL2Getter(options) {
  if (typeof options.getWebGL2 === 'function') return options.getWebGL2;
  if (typeof options.getWebGL2Context === 'function') return options.getWebGL2Context;
  const host = options.host || options.platform || options.env?.host || options.env?.platform;
  if (host && typeof host.getWebGL2Context === 'function') {
    return () => host.getWebGL2Context();
  }
  if (options.gl && isObjectLike(options.gl)) {
    return () => options.gl;
  }
  return null;
}

function elementLabel(element) {
  if (!element || typeof element !== 'object') return String(element);
  if (typeof element.id === 'string' && element.id) return `#${element.id}`;
  if (typeof element.tagName === 'string') return element.tagName;
  if (typeof element.nodeName === 'string') return element.nodeName;
  return 'object';
}

export function createCanvasBackend(options = {}) {
  const opts = options === undefined ? {} : options;
  if (!isObjectLike(opts)) {
    throw createCanvasHostError(TypeError, CODES.INVALID_OPTIONS, 'createCanvasBackend: options must be an object', { received: typeof options });
  }

  const env = opts.env && typeof opts.env === 'object' ? opts.env : null;
  const injectedFactory = resolveFactoryFromEnv(env, opts);
  const realCanvasFactory = resolveRealCanvasFactory(opts, env);

  const getWebGL2 = resolveWebGL2Getter(opts);
  const adoptHostCanvasElement = opts.adoptHostCanvasElement === true;
  const maxCanvasSize = opts.maxCanvasSize === undefined || opts.maxCanvasSize === null
    ? null
    : Number(opts.maxCanvasSize);
  if (maxCanvasSize !== null && (!Number.isFinite(maxCanvasSize) || maxCanvasSize <= 0)) {
    throw createCanvasHostError(
      RangeError,
      CODES.INVALID_OPTIONS,
      `createCanvasBackend: options.maxCanvasSize must be a positive finite number, got ${String(opts.maxCanvasSize)}`,
      { received: typeof opts.maxCanvasSize },
    );
  }
  const wrapContexts = opts.wrapContexts !== false;
  const enhanceContext = opts.enhanceContext === true;
  const defaultContextAttributes = isObjectLike(opts.contextAttributes) ? { ...opts.contextAttributes } : {};
  const strictErrors = opts.strictErrors === true;

  const records = new WeakMap();
  const allRecords = new Set();

  let getContextCalls = 0;
  let contextCacheHits = 0;
  let contextsCreated = 0;
  let hostCanvasesCreated = 0;
  let sizeSyncs = 0;
  let resizeClears = 0;
  let zeroClampedSyncs = 0;
  let webgl2Requests = 0;
  let webgl2Passthroughs = 0;
  let toDataURLCalls = 0;
  let toDataURLFallbackEncodes = 0;
  let unsupportedKindRequests = 0;
  let enhancedMeasureTextCalls = 0;
  let errors = 0;
  let disposed = false;

  function assertUsable(operation) {
    if (disposed) {
      throw createCanvasHostError(Error, CODES.DISPOSED, `createCanvasBackend.${operation}: backend has been disposed`);
    }
  }

  function getOrCreateRecord(element, operation) {
    if (!isObjectLike(element)) {
      errors += 1;
      throw createCanvasHostError(TypeError, CODES.INVALID_ELEMENT, `createCanvasBackend.${operation}: canvas element must be an object, got ${elementLabel(element)}`, { elementType: typeof element });
    }
    let rec = records.get(element);
    if (!rec) {
      rec = {
        element,
        hostCanvas: null,
        context2d: null,
        rawContext2d: null,
        context2dAttrs: null,
        webgl2Context: null,
        webgl2Attempted: false,
        dirtyVersion: 0,
        width: 0,
        height: 0,
        sizeInitialized: false,
        directHostCanvas: false,
        encodeCanvas: null,
        wrapperOwner: null,
      };
      // One registration object per record for the shared-wrapper owner set
      // (M645); release()/dispose() unregister exactly this object.
      rec.wrapperOwner = {
        onMutate: () => markRecordDirty(rec),
        resolveDrawSource: (src) => resolveDrawSourceForBackend(src),
        enhance: enhanceContext,
        onMeasureText: () => { enhancedMeasureTextCalls += 1; },
      };
      records.set(element, rec);
      allRecords.add(rec);
    }
    return rec;
  }

  function markRecordDirty(rec) {
    rec.dirtyVersion += 1;
  }

  function assertSizeWithinCap(width, height, operation) {
    if (maxCanvasSize === null) return;
    if (width > maxCanvasSize || height > maxCanvasSize) {
      errors += 1;
      throw createCanvasHostError(
        RangeError,
        CODES.SIZE_EXCEEDED,
        `createCanvasBackend.${operation}: requested canvas size ${Math.floor(width)}x${Math.floor(height)} exceeds maxCanvasSize ${Math.floor(maxCanvasSize)}`,
        { operation, width: Math.floor(width), height: Math.floor(height), maxSize: Math.floor(maxCanvasSize) },
      );
    }
  }

  function ensureHostCanvas(rec, width, height, operation) {
    if (rec.hostCanvas) {
      syncHostCanvasSize(rec, width, height, operation);
      return rec.hostCanvas;
    }
    assertSizeWithinCap(width, height, operation);
    if (adoptHostCanvasElement && isHostCanvasLike(rec.element) && !isAirVnodeElementLike(rec.element)) {
      rec.hostCanvas = rec.element;
      rec.directHostCanvas = true;
      hostCanvasesCreated += 1;
      try {
        Object.defineProperty(rec.hostCanvas, '__airHostCanvas', { value: true, configurable: true, enumerable: false });
      } catch {
        rec.hostCanvas.__airHostCanvas = true;
      }
      syncHostCanvasSize(rec, width, height, operation);
      return rec.hostCanvas;
    }
    if (typeof injectedFactory !== 'function') {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.FACTORY_MISSING,
        `createCanvasBackend.${operation}: no host canvas factory available; pass createHostCanvas(width, height, element) or an env with createCanvas / OffscreenCanvas / document.createElement`,
        { operation, kind: '2d', width, height },
      );
    }

    let hostCanvas = null;
    try {
      hostCanvas = injectedFactory(width, height, rec.element);
    } catch (err) {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.FACTORY_FAILED,
        `createCanvasBackend.${operation}: createHostCanvas(${width}, ${height}) threw: ${err && err.message ? err.message : String(err)}`,
        { operation, width, height },
        err,
      );
    }

    if (!isHostCanvasLike(hostCanvas)) {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.FACTORY_FAILED,
        `createCanvasBackend.${operation}: createHostCanvas returned an invalid host canvas (expected object with getContext)`,
        { operation, width, height, received: hostCanvas === null ? 'null' : typeof hostCanvas },
      );
    }

    rec.hostCanvas = hostCanvas;
    rec.directHostCanvas = hostCanvas === rec.element;
    if (hostCanvas !== rec.element) {
      records.set(hostCanvas, rec);
    }
    hostCanvasesCreated += 1;
    try {
      Object.defineProperty(hostCanvas, '__airHostCanvas', { value: true, configurable: true, enumerable: false });
    } catch {
      hostCanvas.__airHostCanvas = true;
    }
    syncHostCanvasSize(rec, width, height, operation);
    return hostCanvas;
  }

  function syncHostCanvasSize(rec, width, height, operation) {
    assertSizeWithinCap(width, height, operation);
    const hostCanvas = rec.hostCanvas;
    const targetW = Math.max(1, Math.round(width));
    const targetH = Math.max(1, Math.round(height));
    if ((targetW !== width || targetH !== height) && (width <= 0 || height <= 0)) {
      zeroClampedSyncs += 1;
    }
    const curW = readBackingDimension(hostCanvas, 'width');
    const curH = readBackingDimension(hostCanvas, 'height');
    const trackedChanged = rec.sizeInitialized && (rec.width !== targetW || rec.height !== targetH);
    const sizeChanged = curW !== targetW || curH !== targetH || !rec.sizeInitialized || trackedChanged;
    // An adopted host canvas (hostCanvas === element) already resized/cleared itself
    // when the element was mutated, so count the tracked change as a resize clear
    // even when no backing write is needed below.
    const hostResizedItself = trackedChanged && curW === targetW && curH === targetH;

    if (hostResizedItself) {
      sizeSyncs += 1;
      resizeClears += 1;
    }

    if (curW !== targetW || curH !== targetH) {
      try {
        if (curW !== targetW) hostCanvas.width = targetW;
        if (curH !== targetH) hostCanvas.height = targetH;
      } catch (err) {
        errors += 1;
        throw createCanvasHostError(
          Error,
          CODES.SIZE_SYNC_FAILED,
          `createCanvasBackend.${operation}: failed to sync host canvas size to ${targetW}x${targetH}: ${err && err.message ? err.message : String(err)}`,
          { operation, width: targetW, height: targetH },
          err,
        );
      }
      sizeSyncs += 1;
      if (rec.sizeInitialized) resizeClears += 1;
    }

    if (sizeChanged) {
      markRecordDirty(rec);
      rec.width = targetW;
      rec.height = targetH;
      rec.sizeInitialized = true;
    }
  }

  function resolveDrawSourceForBackend(source) {
    if (!isObjectLike(source)) return source;
    if (source.__airHostCanvas === true) return source;
    const direct = unwrapSource(source);
    if (direct !== source) return resolveDrawSourceForBackend(direct);
    if (source._source && source._source !== source) return resolveDrawSourceForBackend(source._source);
    const attrsMap = readAttrsMapLike(source);
    if (attrsMap && typeof attrsMap.get === 'function' && attrsMap.get('canvasRef')) {
      return resolveDrawSourceForBackend(attrsMap.get('canvasRef'));
    }
    if (source.attrs && source.attrs.canvasRef) return resolveDrawSourceForBackend(source.attrs.canvasRef);

    const rec = records.get(source);
    if (rec) {
      if (rec.webgl2Context && !rec.context2d) {
        return rec.webgl2Context.canvas && isObjectLike(rec.webgl2Context.canvas) ? rec.webgl2Context.canvas : source;
      }
      // A live record whose backing was never minted (e.g. this resolver is
      // consulted through a shared wrapper before the owning backend created
      // its context): return the existing host canvas without minting, so
      // the next owner in the chain can resolve instead. Only records this
      // backend actually holds a context for are resolved here.
      if (rec.context2d) {
        const host = ensureHostCanvas(rec, readDimension(rec.element, 'width'), readDimension(rec.element, 'height'), 'drawSource');
        return host || source;
      }
      return source;
    }

    if (isHostCanvasLike(source) && !isVirtualElementLike(source)) return source;
    if (looksLikeCanvasElement(source) || isVirtualElementLike(source)) {
      const host = getOrCreateHostCanvas(source);
      if (host) return host;
    }
    return source;
  }

  function mergeContextAttrs(attrs) {
    if (!isObjectLike(attrs)) return { ...defaultContextAttributes };
    return { ...defaultContextAttributes, ...attrs };
  }

  function getContext2D(element, attrs) {
    const rec = getOrCreateRecord(element, 'getContext');
    if (rec.webgl2Context) {
      return null;
    }
    const width = readDimension(element, 'width');
    const height = readDimension(element, 'height');
    const hostCanvas = ensureHostCanvas(rec, width, height, 'getContext');

    if (rec.context2d) {
      return rec.context2d;
    }

    const contextAttrs = mergeContextAttrs(attrs);
    let ctx = null;
    try {
      ctx = hostCanvas.getContext('2d', contextAttrs);
    } catch (err) {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.CONTEXT_2D_UNAVAILABLE,
        `createCanvasBackend.getContext: host canvas getContext('2d') threw: ${err && err.message ? err.message : String(err)}`,
        { kind: '2d', element: elementLabel(element) },
        err,
      );
    }
    if (!ctx) {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.CONTEXT_2D_UNAVAILABLE,
        'createCanvasBackend.getContext: host canvas returned null for 2d context',
        { kind: '2d', element: elementLabel(element) },
      );
    }

    rec.rawContext2d = ctx;
    rec.context2dAttrs = contextAttrs;
    rec.context2d = wrapContexts
      ? registerWrappedOwner(ctx, rec.wrapperOwner)
      : ctx;
    contextsCreated += 1;
    markRecordDirty(rec);
    return rec.context2d;
  }

  function getContextWebGL2(element, attrs) {
    const rec = getOrCreateRecord(element, 'getContext');
    webgl2Requests += 1;
    if (rec.context2d) {
      return null;
    }
    if (rec.webgl2Attempted) {
      return rec.webgl2Context;
    }
    rec.webgl2Attempted = true;
    if (typeof getWebGL2 !== 'function') {
      rec.webgl2Context = null;
      return null;
    }
    let gl = null;
    try {
      gl = getWebGL2(element, attrs) || null;
    } catch (err) {
      rec.webgl2Context = null;
      errors += 1;
      if (strictErrors) {
        throw createCanvasHostError(
          Error,
          CODES.WEBGL2_UNAVAILABLE,
          `createCanvasBackend.getContext: getWebGL2 threw: ${err && err.message ? err.message : String(err)}`,
          { kind: 'webgl2', element: elementLabel(element) },
          err,
        );
      }
      return null;
    }
    rec.webgl2Context = gl;
    if (gl) {
      webgl2Passthroughs += 1;
      rec.hostCanvas = gl.canvas && isObjectLike(gl.canvas) ? gl.canvas : element;
      rec.directHostCanvas = true;
      if (!records.has(rec.hostCanvas)) records.set(rec.hostCanvas, rec);
      markRecordDirty(rec);
    }
    return gl;
  }

  function getContext(canvasEl, kind, attrs) {
    assertUsable('getContext');
    getContextCalls += 1;
    const type = kind === undefined || kind === null ? '2d' : String(kind).toLowerCase();
    // M860: canonicalize alias spellings ({ canvasEl } / { __raw } / host
    // canvas / any backing-field wrapper) to the record element so every
    // spelling of one canvas shares a single record, context, and backing.
    const element = canonicalizeContextElement(canvasEl);
    if (type === '2d') {
      const existing = isObjectLike(element) ? records.get(element) : null;
      if (existing && existing.context2d) contextCacheHits += 1;
      return getContext2D(element, attrs);
    }
    if (type === 'webgl2') {
      return getContextWebGL2(element, attrs);
    }
    unsupportedKindRequests += 1;
    return null;
  }

  function toDataURL(canvasEl, type, quality) {
    assertUsable('toDataURL');
    toDataURLCalls += 1;
    if (!isObjectLike(canvasEl)) {
      errors += 1;
      throw createCanvasHostError(TypeError, CODES.INVALID_ELEMENT, `createCanvasBackend.toDataURL: canvas element must be an object, got ${elementLabel(canvasEl)}`);
    }

    const mime = type === undefined || type === null || type === '' ? 'image/png' : String(type);
    const rec = lookupRecord(canvasEl);

    if (rec && rec.webgl2Context && !rec.context2d) {
      const glHostCanvas = (rec.webgl2Context.canvas && isObjectLike(rec.webgl2Context.canvas))
        ? rec.webgl2Context.canvas
        : (rec.hostCanvas || canvasEl);
      if (typeof glHostCanvas.toDataURL === 'function') {
        try {
          return quality === undefined ? glHostCanvas.toDataURL(mime) : glHostCanvas.toDataURL(mime, quality);
        } catch (err) {
          errors += 1;
          throw createCanvasHostError(
            Error,
            CODES.TO_DATA_URL_FAILED,
            `createCanvasBackend.toDataURL: webgl2 canvas toDataURL failed: ${err && err.message ? err.message : String(err)}`,
            { kind: 'webgl2', mime },
            err,
          );
        }
      }
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.TO_DATA_URL_UNSUPPORTED,
        'createCanvasBackend.toDataURL: webgl2 canvas has no toDataURL backing (requires preserveDrawingBuffer or injected host canvas with toDataURL)',
        { kind: 'webgl2', mime },
      );
    }

    if (rec && rec.webgl2Context) {
      if (!rec.context2d) {
        errors += 1;
        throw createCanvasHostError(
          Error,
          CODES.TO_DATA_URL_UNSUPPORTED,
          'createCanvasBackend.toDataURL: canvas is already bound to a webgl2 context',
          { kind: 'webgl2', mime },
        );
      }
    }

    // M795: when the input was an alias (host canvas / wrapper), size from
    // the record's element attributes exactly like the element spelling.
    const sizeSource = rec ? rec.element : canvasEl;
    const width = readDimension(sizeSource, 'width');
    const height = readDimension(sizeSource, 'height');
    const targetRec = rec || getOrCreateRecord(canvasEl, 'toDataURL');
    const hostCanvas = ensureHostCanvas(targetRec, width, height, 'toDataURL');

    if (typeof hostCanvas.toDataURL !== 'function') {
      const encoded = tryEncodeViaRealBacking(targetRec, hostCanvas, mime, quality);
      if (encoded !== null && encoded !== undefined) return encoded;
      if (typeof hostCanvas.convertToBlob === 'function' && opts.asyncToDataURL !== true) {
        errors += 1;
        throw createCanvasHostError(
          Error,
          CODES.TO_DATA_URL_UNSUPPORTED,
          'createCanvasBackend.toDataURL: host canvas is an OffscreenCanvas without synchronous toDataURL; provide an HTMLCanvasElement factory for synchronous toDataURL',
          { mime, hint: 'OffscreenCanvas.convertToBlob' },
        );
      }
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.TO_DATA_URL_UNSUPPORTED,
        'createCanvasBackend.toDataURL: host canvas does not support toDataURL()',
        { mime },
      );
    }

    try {
      if (quality === undefined) {
        return mime === undefined ? hostCanvas.toDataURL() : hostCanvas.toDataURL(mime);
      }
      return hostCanvas.toDataURL(mime, quality);
    } catch (err) {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.TO_DATA_URL_FAILED,
        `createCanvasBackend.toDataURL: host canvas toDataURL failed: ${err && err.message ? err.message : String(err)}`,
        { mime, quality: quality === undefined ? null : quality },
        err,
      );
    }
  }

  // Copy the (possibly OffscreenCanvas) drawing backing into a lazily created real
  // canvas and encode there. Returns null when no real-canvas factory is available,
  // the minted canvas still lacks toDataURL, or the pixel copy itself fails — the
  // caller then raises the structured TO_DATA_URL_UNSUPPORTED error as before.
  function tryEncodeViaRealBacking(rec, hostCanvas, mime, quality) {
    if (typeof realCanvasFactory !== 'function') return null;
    const width = Math.max(1, Math.round(readBackingDimension(hostCanvas, 'width') > 0
      ? readBackingDimension(hostCanvas, 'width')
      : rec.width));
    const height = Math.max(1, Math.round(readBackingDimension(hostCanvas, 'height') > 0
      ? readBackingDimension(hostCanvas, 'height')
      : rec.height));

    let encodeCanvas = rec.encodeCanvas;
    if (!encodeCanvas || typeof encodeCanvas.toDataURL !== 'function') {
      let minted = null;
      try {
        minted = realCanvasFactory(width, height, rec.element);
      } catch {
        return null;
      }
      if (!isHostCanvasLike(minted) || typeof minted.toDataURL !== 'function') return null;
      encodeCanvas = minted;
      rec.encodeCanvas = minted;
    }

    if (readBackingDimension(encodeCanvas, 'width') !== width
      || readBackingDimension(encodeCanvas, 'height') !== height) {
      try {
        encodeCanvas.width = width;
        encodeCanvas.height = height;
      } catch {
        return null;
      }
    }

    try {
      const sourceCtx = rec.rawContext2d || null;
      let encodeCtx = null;
      if (typeof encodeCanvas.getContext === 'function') {
        encodeCtx = encodeCanvas.getContext('2d');
      }
      if (encodeCtx && sourceCtx && typeof sourceCtx.getImageData === 'function'
        && typeof encodeCtx.putImageData === 'function') {
        const pixels = sourceCtx.getImageData(0, 0, width, height);
        encodeCtx.putImageData(pixels, 0, 0);
      } else if (encodeCtx && typeof encodeCtx.drawImage === 'function') {
        encodeCtx.drawImage(hostCanvas, 0, 0);
      } else {
        return null;
      }
      const encoded = quality === undefined ? encodeCanvas.toDataURL(mime) : encodeCanvas.toDataURL(mime, quality);
      toDataURLFallbackEncodes += 1;
      return encoded;
    } catch {
      return null;
    }
  }

  // M795 + M860: resolve a record from any accepted alias — the element itself,
  // its minted host canvas, a `{ __raw }` wrapper of either, or a wrapper
  // naming one via any backing field. The field list mirrors the presenter
  // upload/readback vocabulary (`canvasEl` / `mainCanvas` / `elementOrCanvas` /
  // `canvasElement` / `source` / `hostCanvas` / `backing` join `canvas` /
  // `element`) so one canvas can never fork into a second backend record
  // through a differently-spelled alias. Direct element/host hits win;
  // `__raw` is tried first, then the backing fields in order, unwrapping one
  // nested `__raw` per field.
  const WRAPPER_FIELDS = ['canvas', 'element', 'canvasEl', 'mainCanvas', 'elementOrCanvas', 'canvasElement', 'source', 'hostCanvas', 'backing'];

  function lookupRecord(input) {
    if (!isObjectLike(input)) return null;
    const direct = records.get(input);
    if (direct) return direct;
    const raw = input.__raw;
    if (isObjectLike(raw) && raw !== input) {
      const byRaw = records.get(raw);
      if (byRaw) return byRaw;
    }
    for (const field of WRAPPER_FIELDS) {
      const inner = input[field];
      if (!isObjectLike(inner) || inner === input) continue;
      const byInner = records.get(inner);
      if (byInner) return byInner;
      const innerRaw = inner.__raw;
      if (isObjectLike(innerRaw) && innerRaw !== inner) {
        const byInnerRaw = records.get(innerRaw);
        if (byInnerRaw) return byInnerRaw;
      }
    }
    return null;
  }

  // M860 + M860-r2: canonicalize a getContext target to the record's element
  // (or the wrapped element itself) so alias spellings share one record/
  // context instead of minting a parallel record keyed by the wrapper object.
  // A wrapper observed before its element has any record resolves to the
  // inner element/host canvas; an unresolvable input stays as-is (the
  // existing INVALID_ELEMENT / FACTORY_MISSING paths then apply unchanged).
  // Mutually-wrapping wrappers ({ a.canvasEl = b; b.canvasEl = a }) carry a
  // visited set, mirroring the presenter `_seen` guard: a revisited node
  // aborts to the input itself so the caller raises the structured
  // INVALID_ELEMENT error instead of recursing to a RangeError. Multi-field
  // hybrids prefer a field whose canonicalization hits a tracked record
  // over the first positional field, mirroring lookupRecord, so a dead
  // first field never forks a record away from a tracked later field.
  function canonicalizeContextElement(input, _seen) {
    if (!isObjectLike(input)) return input;
    const seen = _seen || new Set();
    // Cycle abort: a revisited wrapper names no element; null flows into
    // getOrCreateRecord's structured INVALID_ELEMENT error in getContext.
    if (seen.has(input)) return null;
    seen.add(input);
    if (records.has(input)) {
      const rec = records.get(input);
      // A minted host canvas keyed directly (records maps host -> rec too)
      // canonicalizes to its element, matching getContext(host) behavior.
      return rec ? rec.element : input;
    }
    const raw = input.__raw;
    if (isObjectLike(raw) && raw !== input && !seen.has(raw)) {
      const byRaw = records.get(raw);
      if (byRaw) return byRaw.element;
      // One level: { __raw: { canvasEl } } style chains resolve through the
      // same field list before falling back to the raw value itself (via the
      // `__raw` tail of canonicalizeContextObject below).
      const inner = canonicalizeContextObject(raw, seen);
      if (inner !== null) return inner;
    }
    const resolved = canonicalizeContextObject(input, seen);
    if (resolved !== null) return resolved;
    // Wrapper-shaped input whose fields all dead-end (mutual cycle) names no
    // element: null -> INVALID_ELEMENT. A bare object is the element itself.
    return isWrapperShaped(input) ? null : input;
  }

  function isWrapperShaped(input) {
    if (isObjectLike(input.__raw)) return true;
    for (const field of WRAPPER_FIELDS) {
      if (isObjectLike(input[field])) return true;
    }
    return false;
  }

  // Canonicalize a wrapper object (no direct record / `__raw` handled by the
  // caller): try every backing field in order, preferring one that lands on
  // a tracked record, then fall back to the first field whose canonical form
  // differs from the input. `__raw` chains are followed with the visited
  // guard. Returns null when nothing resolves (mutual-cycle abort included).
  function canonicalizeContextObject(input, seen) {
    let firstUnwrapped = null;
    for (const field of WRAPPER_FIELDS) {
      const inner = input[field];
      if (!isObjectLike(inner) || inner === input || seen.has(inner)) continue;
      const resolved = canonicalizeContextElement(inner, seen);
      if (!isObjectLike(resolved) || resolved === input) continue;
      if (records.has(resolved)) return resolved;
      if (firstUnwrapped === null) firstUnwrapped = resolved;
    }
    if (firstUnwrapped !== null) return firstUnwrapped;
    const raw = input.__raw;
    if (isObjectLike(raw) && raw !== input && !seen.has(raw)) {
      const byRaw = records.get(raw);
      if (byRaw) return byRaw.element;
      const resolved = canonicalizeContextElement(raw, seen);
      if (isObjectLike(resolved) && resolved !== input) return resolved;
    }
    return null;
  }

  function getHostCanvas(canvasElOrInput) {
    assertUsable('getHostCanvas');
    if (!isObjectLike(canvasElOrInput)) return null;
    const rec = lookupRecord(canvasElOrInput);
    if (rec) {
      // A record that was never minted (getDirtyVersion-only lookups create
      // one) has no host canvas yet; callers keep the legacy null here.
      return rec.hostCanvas || null;
    }
    if (isHostCanvasLike(canvasElOrInput) && (canvasElOrInput.__airHostCanvas || !isVirtualElementLike(canvasElOrInput))) {
      return unwrapSource(canvasElOrInput);
    }
    if (isHostCanvasLike(canvasElOrInput.hostCanvas)) {
      return unwrapSource(canvasElOrInput.hostCanvas);
    }
    return null;
  }

  function getOrCreateHostCanvas(canvasElOrInput) {
    assertUsable('getOrCreateHostCanvas');
    const existing = getHostCanvas(canvasElOrInput);
    if (existing) return existing;
    if (!isObjectLike(canvasElOrInput)) {
      throw createCanvasHostError(TypeError, CODES.INVALID_ELEMENT, 'createCanvasBackend.getOrCreateHostCanvas: canvas element must be an object');
    }
    getContext(canvasElOrInput, '2d');
    return getHostCanvas(canvasElOrInput);
  }

  function getRawContext2D(canvasEl) {
    assertUsable('getRawContext2D');
    if (!isObjectLike(canvasEl)) return null;
    const rec = lookupRecord(canvasEl);
    if (rec && rec.rawContext2d) return rec.rawContext2d;
    return null;
  }

  function getDirtyVersion(canvasElOrInput) {
    assertUsable('getDirtyVersion');
    if (!isObjectLike(canvasElOrInput)) return null;
    const rec = lookupRecord(canvasElOrInput);
    if (rec) {
      // WebGL2 passthrough records (same exclusion as the toDataURL webgl2 branch):
      // never resize their possibly-shared GL canvas from a read-only version query.
      if (rec.hostCanvas && !(rec.webgl2Context && !rec.context2d)) {
        // A version query is read-only callers' hot path: the presenter polls it
        // every frame. A failed sync (throwing backing setter, or an over-cap
        // resize) must not break the poll — return the last known version.
        // syncElement/getContext still surface the structured failure.
        try {
          syncHostCanvasSize(rec, readDimension(rec.element, 'width'), readDimension(rec.element, 'height'), 'getDirtyVersion');
        } catch {
          // last known version below
        }
      }
      return rec.dirtyVersion;
    }
    if (typeof canvasElOrInput.__drawVersion === 'function') {
      try {
        return canvasElOrInput.__drawVersion();
      } catch {
        return null;
      }
    }
    if (typeof canvasElOrInput.drawVersion === 'number' && Number.isFinite(canvasElOrInput.drawVersion)) {
      return canvasElOrInput.drawVersion;
    }
    if (typeof canvasElOrInput.dirtyVersion === 'number' && Number.isFinite(canvasElOrInput.dirtyVersion)) {
      return canvasElOrInput.dirtyVersion;
    }
    if (typeof canvasElOrInput.getDirtyVersion === 'function' && canvasElOrInput !== api) {
      try {
        const v = canvasElOrInput.getDirtyVersion();
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
      } catch {
        return null;
      }
    }
    return null;
  }

  function markDirty(canvasEl) {
    assertUsable('markDirty');
    if (!isObjectLike(canvasEl)) return false;
    const rec = lookupRecord(canvasEl);
    if (!rec) return false;
    markRecordDirty(rec);
    return true;
  }

  function syncElement(canvasEl) {
    assertUsable('syncElement');
    if (!isObjectLike(canvasEl)) {
      throw createCanvasHostError(TypeError, CODES.INVALID_ELEMENT, 'createCanvasBackend.syncElement: canvas element must be an object');
    }
    const rec = lookupRecord(canvasEl);
    if (!rec || !rec.hostCanvas) return false;
    // M795: sync from the record's element attributes, so a host-canvas (or
    // wrapper) alias syncs exactly like syncElement(element) instead of
    // reading width/height off the backing itself (a no-op).
    syncHostCanvasSize(rec, readDimension(rec.element, 'width'), readDimension(rec.element, 'height'), 'syncElement');
    return true;
  }

  function release(canvasEl) {
    assertUsable('release');
    if (!isObjectLike(canvasEl)) return false;
    const rec = lookupRecord(canvasEl);
    if (!rec) return false;
    // Unregister from any shared wrapper so the released record stops
    // receiving dirty bumps and stops resolving sources for other backends
    // sharing the same raw context (M645).
    unregisterWrappedOwner(rec.rawContext2d, rec.wrapperOwner);
    allRecords.delete(rec);
    if (records.get(rec.element) === rec) records.delete(rec.element);
    if (rec.hostCanvas && records.get(rec.hostCanvas) === rec) records.delete(rec.hostCanvas);
    return true;
  }

  // True when any live record's shared wrapper state is enhanced (P2-4):
  // a plain backend whose context was upgraded by an enhanced co-owner
  // reports the effective behavior its games actually observe.
  function effectiveEnhanceForRecordSet() {
    for (const rec of allRecords) {
      const entry = rec.rawContext2d ? WRAPPED_CONTEXTS.get(rec.rawContext2d) : null;
      if (entry && entry.state && entry.state.enhance === true) return true;
    }
    return false;
  }

  function getStats() {
    return {
      getContextCalls,
      contextCacheHits,
      contextsCreated,
      hostCanvasesCreated,
      trackedElements: allRecords.size,
      sizeSyncs,
      resizeClears,
      zeroClampedSyncs,
      webgl2Requests,
      webgl2Passthroughs,
      unsupportedKindRequests,
      enhancedMeasureTextCalls,
      // P2-4: effective flag — true when this backend asked for enhancement
      // OR when its (shared) context was upgraded by an enhanced co-owner.
      enhanceContext: enhanceContext || effectiveEnhanceForRecordSet(),
      toDataURLCalls,
      toDataURLFallbackEncodes,
      errors,
      disposed,
    };
  }

  function getCanvasElements() {
    assertUsable('getCanvasElements');
    const out = [];
    for (const rec of allRecords) {
      if (rec.context2d) out.push(rec.element);
    }
    return out;
  }

  function getPrimaryElement() {
    assertUsable('getPrimaryElement');
    const list = getCanvasElements();
    return list.length > 0 ? list[0] : null;
  }

  function dispose() {
    // Unregister every record's wrapper owner first: a disposed backend must
    // not keep minting/syncing canvases or dirtying records through a wrapper
    // another live backend still uses (M645).
    for (const rec of allRecords) {
      unregisterWrappedOwner(rec.rawContext2d, rec.wrapperOwner);
    }
    allRecords.clear();
    disposed = true;
  }

  const api = {
    getContext,
    toDataURL,
    getHostCanvas,
    getOrCreateHostCanvas,
    getRawContext2D,
    getDirtyVersion,
    markDirty,
    syncElement,
    getCanvasElements,
    getPrimaryElement,
    release,
    getStats,
    dispose,
    isCanvasElement: looksLikeCanvasElement,
  };

  return api;
}

export function getUnwrappedContext2D(context) {
  if (!isObjectLike(context)) return context;
  return RAW_CONTEXTS.get(context) || context.__raw || context;
}
